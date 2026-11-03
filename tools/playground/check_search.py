"""Exercise the packaged search API through an independent Playground MCP grant.

Uses synthetic fixtures and optional public website searches. Never attaches to
main Zen, imports personal state, or persists the temporary bearer token.
"""
import argparse
import base64
import html
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen
import uuid

from bridge import Bridge
from marionette import ELEMENT_KEY


class Fixture(BaseHTTPRequestHandler):
    leaks = 0
    expected_cookie = ""
    saw_strict_cookie = False
    post_query = None

    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', '0'))).decode('utf-8')
        Fixture.post_query = parse_qs(body).get('q', [None])[0]
        self.path = '/?' + body
        self.do_GET()

    def do_GET(self):
        if self.path.startswith('/leak'):
            Fixture.leaks += 1
        args = parse_qs(urlsplit(self.path).query)
        query = args.get('q', ['cable'])[0]
        if query == 'cookie':
            Fixture.saw_strict_cookie = ('zen-search-probe=' + Fixture.expected_cookie) in self.headers.get('Cookie', '')
        page = int(args.get('page', ['1'])[0])
        if query == 'redirect' and 'trace' in args:
            self.send_response(302)
            self.send_header('Location', '/?q=challenge')
            self.end_headers()
            return
        special = {'empty': '<p class="empty">No results</p>',
                   'broken': '', 'challenge': '<p class="challenge">Challenge</p>',
                   'login': '<form class="login"><input type="password"></form>', 'slow': '<p class="loading">Loading</p>'}
        numbers = range(1, 151) if query == 'many' else range(page * 2 - 1, page * 2 + 1)
        rows = ''.join('<article><a class="title" href="/item/%d">%s %d</a><span class="price">JPY 1200</span></article>' %
                       (n, html.escape(query), n) for n in numbers)
        content = special.get(query, rows)
        if query == 'redirect':
            content = '<script>location.replace("/?q=redirect&trace=site")</script>'
        if query == 'delayed':
            content = '<p class="loading">Loading</p><script>setTimeout(()=>{document.querySelector(".results").innerHTML=' + json.dumps(rows) + '},500)</script>'
        next_link = '<a class="next" href="/?%s">Next</a>' % html.escape(urlencode({'q': query, 'page': 2})) if page == 1 else ''
        previous = '<a class="previous" href="/?%s">Previous</a>' % html.escape(urlencode({'q': query, 'page': 1})) if page == 2 else ''
        if query in ('empty', 'many'):
            next_link = previous = ''
        body = ('<!doctype html><meta charset="utf-8"><title>Search fixture</title>'
                '<main class="results">%s</main><nav>%s%s<a class="page" href="/?%s">2</a></nav>'
                '<span class="current">%d</span><span class="total-pages">2</span><span class="total-results">4</span>' %
                (content, next_link, previous, html.escape(urlencode({'q': query, 'page': 2})), page)).encode()
        if query == 'empty':
            body = body.replace(b'<span class="total-pages">2</span>', b'<span class="total-pages">0</span>').replace(b'<span class="total-results">4</span>', b'<span class="total-results">0</span>')
        if query == 'scroll':
            body += b'''<style>.next{display:block;margin-top:4000px}</style>
            <script>const append=()=>{if(!window.__scrolled){window.__scrolled=true;
            document.querySelector('.results').insertAdjacentHTML('beforeend',
            '<article><a class="title" href="/item/3">Scrolled 3</a></article><article><a class="title" href="/item/4">Scrolled 4</a></article>');
            document.querySelector('.next').style.transform='scale(0)';}};
            addEventListener('scroll',()=>{if(scrollY>0)append();},{passive:true});
            document.querySelector('.next').onclick=e=>{e.preventDefault();window.__clicked=(window.__clicked||0)+1;append();};</script>'''
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        if query == 'seed':
            self.send_header('Set-Cookie', 'zen-search-probe=' + Fixture.expected_cookie + '; Path=/; SameSite=Strict; HttpOnly')
        self.end_headers()
        self.wfile.write(body)


class Probe:
    def __init__(self, repo, output, live, source_sha=None):
        self.repo, self.output, self.live = repo, output, live
        self.source_sha = source_sha
        self.bridge = Bridge(repo)
        self.results = []
        self.counter = 0
        self.token = self.endpoint = self.session = None
        self.searches = []
        self.owned_tabs = set()
        self.window = None
        self.marker = None

    def chrome(self, source, args=None):
        self.bridge.verified()
        self.bridge.client.sock.settimeout(90)
        self.bridge.client.command('WebDriver:SetTimeouts', {'script': 85000})
        result = self.bridge.client.script('const done=arguments[arguments.length-1];(async()=>{' + source +
                                          '})().then(done,error=>done({probeError:String(error)}));', args or [], asynchronous=True)
        if isinstance(result, dict) and 'probeError' in result:
            raise AssertionError(result)
        return result

    def rpc(self, method, params, notify=False):
        self.counter += 1
        headers = {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
                   'Authorization': 'Bearer ' + self.token}
        if self.session:
            headers['Mcp-Session-Id'] = self.session
        payload = {'jsonrpc': '2.0', 'method': method, 'params': params}
        if not notify:
            payload['id'] = self.counter
        with urlopen(Request(self.endpoint, data=json.dumps(payload).encode(), headers=headers), timeout=80) as response:
            self.session = response.headers.get('Mcp-Session-Id', self.session)
            raw = response.read()
            value = json.loads(raw) if raw else {'result': {}}
        assert 'error' not in value, value
        return value['result']

    def call(self, name, args=None):
        value = self.rpc('tools/call', {'name': name, 'arguments': {**({} if name == 'zen_browser_state' else {'instanceId': self.instance}), **(args or {})}})
        data = value.get('structuredContent')
        if not data:
            data = json.loads(value['content'][0]['text'])
        if name == 'zen_search' and data.get('tabId'):
            self.owned_tabs.add(data['tabId'])
        if name == 'zen_search' and data.get('searchId'):
            self.searches.append(data['searchId'])
        return data

    def record(self, name, **value):
        entry = {'name': name, **value}
        self.results.append(entry)
        print(json.dumps(entry), flush=True)

    def fixture_config(self, origin, transform=None, engine_id=None, mode="replace", scroll=False):
        descriptor = {'id': 'synthetic-search', 'name': 'Synthetic search', 'version': 1,
                      'origins': [origin], 'paths': ['/'], 'rows': 'article',
                      'fields': {'title': {'selector': 'a.title'}, 'url': {'selector': 'a.title', 'attribute': 'href'},
                                 'priceText': {'selector': '.price'}},
                      'ready': '.results', 'empty': '.empty', 'emptyText': 'No results',
                      'challenge': '.challenge', 'login': '.login', 'loading': '.loading',
                      'pagination': {'mode': mode, 'next': '.next', 'previous': '.previous', 'pages': '.page',
                                     'currentPage': '.current', 'totalPages': '.total-pages', 'totalResults': '.total-results'}}
        if scroll:
            descriptor['pagination'] = {'mode': 'append', 'next': '.next', 'nextAction': 'click'}
        config = {'enabled': True, 'adapter': descriptor}
        if transform:
            config['transformSource'] = transform
        self.chrome("""
          const {ZenMcpSearchSettings}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpSearchSettings.sys.mjs');
          await ZenMcpSearchSettings.set(arguments[0],arguments[1]);return true;
        """, [engine_id or self.engine_id, config])

    def start(self, query, engine=None, **extra):
        return self.call('zen_search', {'windowId': self.window, 'engineId': engine or self.engine_id,
                                      'query': query, 'timeoutMs': 10000, **extra})

    def close_search(self, value):
        if value.get('searchId'):
            outcome = self.call('zen_search', {'action': 'close', 'searchId': value['searchId']})
            assert outcome.get('closed') is True, outcome

    def content(self, source, args=None):
        self.bridge.client.command('Marionette:SetContext', {'value': 'content'})
        return self.bridge.client.script(source, args or [])

    def element(self, selector):
        self.bridge.client.command('Marionette:SetContext', {'value': 'content'})
        value = self.bridge.client.command('WebDriver:FindElement', {'using': 'css selector', 'value': selector})
        value = value.get('value', value)
        return value[ELEMENT_KEY]

    def click(self, selector):
        self.bridge.client.command('WebDriver:ElementClick', {'id': self.element(selector)})

    def type(self, selector, value):
        element_id = self.element(selector)
        self.bridge.client.command('WebDriver:ElementClear', {'id': element_id})
        self.bridge.client.command('WebDriver:ElementSendKeys', {'id': element_id, 'text': value})

    def wait_content(self, source):
        for _ in range(200):
            value = self.content(source)
            if value:
                return value
            time.sleep(0.1)
        raise AssertionError('Preferences did not reach expected state')

    def check_settings_ui(self, marker, origin):
        self.bridge.client.command('Marionette:SetContext', {'value': 'content'})
        before = set(self.bridge.client.command('WebDriver:GetWindowHandles'))
        pref = self.call('zen_tab', {'action': 'create', 'windowId': self.window, 'url': 'about:preferences#search', 'select': True})
        pref_id = pref['tab']['tabId']
        self.owned_tabs.add(pref_id)
        try:
            handles = set(self.bridge.client.command('WebDriver:GetWindowHandles')) - before
            assert len(handles) == 1, handles
            self.bridge.client.command('WebDriver:SwitchToWindow', {'handle': handles.pop()})
            self.wait_content("return !!document.querySelector('#zenMcpSearchEngine option')")
            self.bridge.client.command('WebDriver:ElementSendKeys', {'id': self.element('#zenMcpSearchEngine'), 'text': marker})
            self.wait_content("return document.querySelector('#zenMcpSearchEngine').value===arguments[0] && !document.querySelector('#zenMcpSearchTest').disabled".replace('arguments[0]', json.dumps(self.engine_id)))
            self.type('#zenMcpSearchQuery', 'cable')
            self.click('#zenMcpSearchTest')
            preview = self.wait_content("const n=document.querySelector('#zenMcpSearchOutput');return n.textContent.includes('\"status\": \"ready\"') && !document.querySelector('#zenMcpSearchTest').disabled && n.textContent")
            assert json.loads(preview)['status'] == 'ready'
            self.type('#zenMcpSearchTransform', "rows => rows.map(row => ({...row,title:row.title+' UI'}))")
            self.click('#zenMcpSearchSave')
            self.wait_content("return !document.querySelector('#zenMcpSearchTest').disabled")
            self.click('#zenMcpSearchTest')
            self.wait_content("return document.querySelector('#zenMcpSearchOutput').textContent.includes(' UI') && !document.querySelector('#zenMcpSearchTest').disabled")
            image = self.bridge.screenshot()
            (self.repo / '.zen-local/search-api/preferences.png').write_bytes(base64.b64decode(image))
            self.click('#zenMcpSearchReset')
            self.wait_content("return document.querySelector('#zenMcpSearchTransform').value==='' && !document.querySelector('#zenMcpSearchTest').disabled")
            saved = self.chrome("const {ZenMcpSearchSettings:s}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpSearchSettings.sys.mjs');return await s.get(arguments[0]);", [self.engine_id])
            assert saved is None, saved
            self.record('native-search-settings-save-test-reset', result='pass')
        finally:
            self.call('zen_tab', {'action': 'close', 'tabId': pref_id})
        self.fixture_config(origin)

    def run(self):
        identity = self.bridge.verified()
        expected = self.source_sha or subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=self.repo, capture_output=True, text=True, check=True).stdout.strip()
        assert identity['source_sha'] == expected, 'Build/package/run current committed source first'
        server = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = 'http://127.0.0.1:' + str(server.server_port)
        marker = 'search-probe-' + uuid.uuid4().hex
        self.marker = marker
        Fixture.expected_cookie = marker
        try:
            grant = self.chrome("""
              const {ZenMcpService:s}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpService.sys.mjs');
              const {SearchService}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');
              await s.init(); const win=s.getWindows()[0];
              if(!win || win.__zenSearchProbe)throw new Error('No clean probe window available');
              const p=win.__zenSearchProbe={marker:arguments[1],service:s,wasEnabled:s.getStatus().enabled,engineIds:[],grantId:null,original:win.gBrowser.selectedTab,baselineTabs:new Set(win.gBrowser.tabs)};
              if(!p.wasEnabled)await s.setEnabled(true);
              const engine=await SearchService.addUserEngine({name:arguments[1],url:arguments[0]+'/?q={searchTerms}'});
              p.engineIds.push(engine.id);
              const grant=await s.addClient(arguments[1]);p.grantId=grant.client.id;
              return {token:grant.token,endpoint:grant.endpoint,engineId:engine.id,windowId:s.windowId(win)};
            """, [origin, marker])
            self.token, self.endpoint, self.engine_id = grant['token'], grant['endpoint'], grant['engineId']
            self.window = grant['windowId']
            self.rpc('initialize', {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': marker, 'version': '1'}})
            self.rpc('notifications/initialized', {}, notify=True)
            state = self.rpc('tools/call', {'name': 'zen_browser_state', 'arguments': {}})['structuredContent']
            assert state['kind'] == 'playground' and state['processId'] == identity['pid'], state
            assert state['build']['sourceURL'].endswith(expected), state['build']
            self.instance = state['instanceId']
            window_state = next(item for item in state['windows'] if item['windowId'] == self.window)
            names = [tool['name'] for tool in self.rpc('tools/list', {})['tools']]
            assert 'zen_search' in names and 'zen_search_engines' in names
            self.fixture_config(origin)
            first = self.start('cable')
            assert first.get('status') == 'ready' and len(first['items']) == 2, first
            assert first['pagination']['totalPages'] == 2 and first['pagination']['totalResults'] == 4, first
            assert next(item for item in self.call('zen_browser_state')['windows'] if item['windowId'] == self.window)['activeTabId'] == window_state['activeTabId']
            second = self.call('zen_search', {'action': 'next', 'searchId': first['searchId']})
            assert second.get('pagination', {}).get('currentPage') == 2, second
            assert first['items'][0]['url'] != second['items'][0]['url'], second
            previous = self.call('zen_search', {'action': 'previous', 'searchId': first['searchId']})
            assert previous['pagination']['currentPage'] == 1, previous
            numbered = self.call('zen_search', {'action': 'page', 'searchId': first['searchId'], 'page': 2})
            assert numbered['pagination']['currentPage'] == 2, numbered
            self.close_search(first)
            self.record('native-search-pagination-focus', result='pass', totalPages=2)
            self.fixture_config(origin, mode='append')
            many = self.start('many', limit=20)
            current = many
            delivered = []
            batches = []
            while True:
                assert current.get('status') == 'ready', current
                delivered.extend(item['id'] for item in current['items'])
                batches.append(len(current['items']))
                if not current['pagination']['next']:
                    break
                assert len(batches) <= 8, batches
                current = self.call('zen_search', {'action': 'next', 'searchId': many['searchId'], 'limit': 20})
            assert len(delivered) == len(set(delivered)) == 150, batches
            assert batches == [20] * 7 + [10], batches
            self.close_search(many)
            self.fixture_config(origin)
            self.record('native-append-window-buffer', result='pass', records=150, batches=batches)

            self.fixture_config(origin, scroll=True)
            scrolling = self.start('scroll')
            assert scrolling.get('status') == 'ready' and len(scrolling['items']) == 2, scrolling
            scrolled = self.call('zen_search', {'action': 'next', 'searchId': scrolling['searchId']})
            assert scrolled.get('status') == 'ready' and len(scrolled['items']) == 2 and not scrolled['pagination']['next'], scrolled
            assert set(i['url'] for i in scrolled['items']).isdisjoint(i['url'] for i in scrolling['items'])
            assert scrolled['pageUrl'] == scrolling['pageUrl'], scrolled
            clicked = self.call('zen_javascript', {'scope': 'page', 'tabId': scrolling['tabId'], 'source': 'window.__clicked||0'})['value']
            # A background refresh driver may emit scroll after the pointer
            # becomes actionable. Both paths must append in this document
            # with at most one activation, never follow the fallback URL.
            assert clicked in (0, 1), clicked
            self.close_search(scrolling)
            self.fixture_config(origin)
            self.record('native-scroll-preparation-append', result='pass', records=4, terminal=True, dispatchedClicks=clicked)

            seed = self.start('seed'); self.close_search(seed)
            cookie = self.start('cookie'); self.close_search(cookie)
            assert Fixture.saw_strict_cookie, 'Native engine navigation dropped SameSite=Strict authentication cookie'
            post_engine = self.chrome("""
              const {SearchService}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');
              const {ZenMcpService:s}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpService.sys.mjs');
              const e=await SearchService.addUserEngine({name:arguments[0],url:arguments[1]+'/',method:'POST',params:new URLSearchParams({q:'{searchTerms}'})});
              s.getWindow(arguments[2]).__zenSearchProbe.engineIds.push(e.id);return e.id;
            """, [marker+'-post',origin,self.window])
            self.fixture_config(origin,engine_id=post_engine)
            posted = self.start('日本語 & cable',engine=post_engine)
            assert posted.get('status') == 'ready' and Fixture.post_query == '日本語 & cable', posted
            self.close_search(posted)
            self.record('native-strict-cookie-and-post-submission', result='pass')
            for query, code in [('empty', None), ('broken', 'search_adapter_broken'), ('challenge', 'search_challenge'), ('redirect', 'search_challenge'), ('login', 'search_login_required'), ('slow', 'search_timeout')]:
                # Semantic-state checks need enough time for a real document
                # transition and the stability window. Keep the deliberately
                # slow case short so it still tests the overall deadline.
                value = self.start(query, timeoutMs=1200 if query == 'slow' else 5000)
                if code:
                    assert value.get('error', {}).get('code') == code, value
                else:
                    assert value.get('status') == 'empty' and value['items'] == [] and value['pagination']['totalResults'] == 0 and not value['pagination']['next'], value
                self.close_search(value)
            delayed = self.start('delayed')
            assert delayed.get('status') == 'ready' and len(delayed['items']) == 2, delayed
            self.close_search(delayed)
            self.record('semantic-errors-empty-delayed-readiness', result='pass')
            self.fixture_config(origin, "rows => rows.map(row => ({...row,title:row.title+' transformed'}))")
            transformed = self.start('cable')
            assert transformed.get('items', [{}])[0].get('title', '').endswith(' transformed'), transformed
            self.close_search(transformed)
            for transform in ['rows => {while(true){}}', 'rows => import("' + origin + '/leak")', "rows => {if(typeof fetch!=='undefined'||typeof Components!=='undefined'||typeof indexedDB!=='undefined'||typeof ({}).constructor.constructor!=='undefined')throw Error('capability');return rows}"]:
                self.fixture_config(origin, transform)
                value = self.start('cable')
                if 'while' in transform or 'import(' in transform:
                    assert value.get('error', {}).get('code') == 'search_adapter_broken', value
                else:
                    assert value.get('status') == 'ready', value
                self.close_search(value)
            assert Fixture.leaks == 0
            self.record('native-transform-isolation-timeout-imports', result='pass', unexpectedRequests=Fixture.leaks)
            self.fixture_config(origin)
            self.check_settings_ui(marker, origin)
            if self.live:
                specs = [('Amazon', 'https://www.amazon.co.jp/s?k={searchTerms}', ['usb c cable', 'ノート']),
                         ('Mercari', 'https://jp.mercari.com/search?keyword={searchTerms}', ['usb c cable', 'ノート']),
                         ('DuckDuckGo', 'https://duckduckgo.com/?q={searchTerms}', ['Firefox browser', '日本語']),
                         ('Google', 'https://www.google.com/search?q={searchTerms}', ['Firefox browser', '日本語']),
                         ('GitHub', 'https://github.com/search?type=repositories&q={searchTerms}', ['mozilla', 'firefox'])]
                for label, url, queries in specs:
                    engine = self.chrome("""
                      const {SearchService}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');
                      const e=await SearchService.addUserEngine({name:arguments[0],url:arguments[1]});
                      const {ZenMcpService:s}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpService.sys.mjs');
                      const w=s.getWindow(arguments[2]);w.__zenSearchProbe.engineIds.push(e.id);return e.id;
                    """, [marker + '-' + label, url, self.window])
                    for index, query in enumerate(queries):
                        value = self.start(query, engine=engine, timeoutMs=20000)
                        passed = value.get('status') == 'ready' and bool(value.get('items'))
                        code = value.get('error', {}).get('code')
                        blocked = code in ('search_challenge', 'search_login_required')
                        self.record('live-' + label, result='pass' if passed else 'blocked' if blocked else 'failed', count=len(value.get('items', [])), error=code, next=bool(value.get('pagination', {}).get('next')))
                        if passed and index == 0 and value.get('pagination', {}).get('next'):
                            next_value = self.call('zen_search', {'action': 'next', 'searchId': value['searchId'], 'timeoutMs': 20000})
                            next_ok = next_value.get('status') == 'ready' and bool(next_value.get('items'))
                            if next_ok:
                                next_ok = any(item['url'] not in {old['url'] for old in value['items']} for item in next_value['items']) or next_value.get('pagination', {}).get('currentPage') != value.get('pagination', {}).get('currentPage')
                            if value.get('pagination', {}).get('mode') == 'append' and next_ok:
                                next_ok = not ({item['url'] for item in value['items']} & {item['url'] for item in next_value['items']})
                            self.record('live-next-' + label, result='pass' if next_ok else 'failed', count=len(next_value.get('items', [])), error=next_value.get('error', {}).get('code'))
                        elif passed and index == 0:
                            self.record('live-next-' + label, result='not_run', reason='No next control observed')
                        self.close_search(value)
        finally:
            try:
                if self.token:
                    for search_id in set(self.searches):
                        try:
                            self.call('zen_search', {'action': 'close', 'searchId': search_id})
                        except Exception:
                            pass
                cleanup = self.chrome("""
                  const {ZenMcpService:s}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpService.sys.mjs');
                  const win=s.getWindows().find(w=>w.__zenSearchProbe?.marker===arguments[0]);
                  if(!win)return {absent:true,remainingTabs:0,enginesRemoved:true,grantRemoved:true,baselinePreserved:true};
                  const p=win.__zenSearchProbe;
                  const {SearchService}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');
                  const {ZenMcpSearchSettings}=ChromeUtils.importESModule('resource:///modules/zen/mcp/ZenMcpSearchSettings.sys.mjs');
                  for(const id of p.engineIds){await ZenMcpSearchSettings.remove(id);const e=SearchService.getEngineById(id);if(e)await SearchService.removeEngine(e);}
                  if(p.grantId)await s.revokeClient(p.grantId);
                  const report={remainingTabs:s.getWindows().flatMap(w=>s.listTabs(w)).filter(t=>arguments[1].includes(s.tabId(t))&&!t.closing).length,enginesRemoved:p.engineIds.every(id=>!SearchService.getEngineById(id)),grantRemoved:!s.getStatus().clients.some(c=>c.id===p.grantId),baselinePreserved:[...p.baselineTabs].every(t=>t.isConnected)};
                  if(!p.wasEnabled)await s.setEnabled(false);
                  if(p.original?.isConnected)win.gBrowser.selectedTab=p.original;
                  delete win.__zenSearchProbe;return report;
                """, [marker, list(self.owned_tabs)])
                cleanup_ok = cleanup['remainingTabs'] == 0 and cleanup['enginesRemoved'] and cleanup['grantRemoved'] and cleanup['baselinePreserved']
                self.record('cleanup', result='pass' if cleanup_ok else 'failed', **cleanup)
                assert cleanup_ok, cleanup
            finally:
                server.shutdown()
                self.bridge.close()
                self.output.parent.mkdir(parents=True, exist_ok=True)
                self.output.write_text(json.dumps({'sourceSha': expected, 'platform': 'macOS ARM64', 'results': self.results}, indent=2) + '\n')
        assert not any(item.get('result') == 'failed' for item in self.results), 'A live engine failed; inspect native receipt'
        print('SEARCH NATIVE CHECKS PASSED', flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--repo', type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument('--output', type=Path)
    parser.add_argument('--live-sites', action='store_true')
    parser.add_argument('--sha', help='Explicit packaged source SHA when only tests/docs advanced HEAD')
    args = parser.parse_args()
    Probe(args.repo, args.output or args.repo / '.zen-local/search-api/native.json', args.live_sites, args.sha).run()


if __name__ == '__main__':
    main()
