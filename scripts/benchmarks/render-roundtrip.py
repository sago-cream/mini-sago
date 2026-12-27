"""Render the measured A/B report as one standalone, credential-free HTML file."""
import json
import sys
from collections import defaultdict, deque
from pathlib import Path

source = Path(sys.argv[1] if len(sys.argv) > 1 else '.data/benchmarks/roundtrip-ab.json')
target = Path(sys.argv[2])
report = json.loads(source.read_text())
labels = {
 'warm.thread_start': ('Fresh conversation setup', 'Creates a fresh conversation and request-specific MCP configuration in the retained process. Overlaps MCP initialization.'),
 'warm.thread_delete': ('Release conversation', 'Deletes this completed conversation and releases its MCP processes; keeps the shared runtime alive.'),
 'discord.typing': ('Typing acknowledgement', 'Runs in the background in B. Only the initial POST blocks preparation in A; refreshes are background work in both.'),
 'discord.nearby_history': ('Nearby-history GET', 'Real Discord request. Replay discards messages newer than the original input, keeping the same empty context.'),
 'host.guild_memory': ('Load server memory', 'Reads the copied production memory snapshot.'),
 'host.reaction_discovery': ('Discover reaction capabilities', 'Cold cache: four parallel Discord reads. Warm cache: in-memory lookup.'),
 'discord.channel_permissions': ('Channel permissions GET', 'Parallel child of reaction discovery.'),
 'discord.bot_permissions': ('Bot member GET', 'Parallel child of reaction discovery.'),
 'discord.guild_roles': ('Guild roles GET', 'Parallel child of reaction discovery.'),
 'discord.guild_emojis': ('Guild emojis GET', 'Parallel child of reaction discovery.'),
 'host.jev': ('Jev route + repository', 'One real TypeSafe HTTP request: request construction, transport, typed judgments, body parsing and validation. Internal network/inference split is unavailable.'),
 'worker.attachments_workspace': ('Prepare workspace / attachments', 'Creates the temporary request workspace. This request has no attachments.'),
 'worker.prompt_config': ('Compile prompt / configuration', 'Builds the same production prompt and CLI configuration. Includes the nested prompt-telemetry write.'),
 'worker.trace_write_start': ('Persist job start', 'Real SQLite write to an isolated benchmark trace database.'),
 'worker.trace_write_prompt': ('Persist prompt metadata', 'Real SQLite update; nested within prompt/config compilation.'),
 'worker.trace_write_finish': ('Persist job result', 'Real SQLite update after worker cleanup.'),
 'worker.trace_sql': ('Previous-trace SQL read', 'Real trace-store query; no previous answer exists for the replayed empty-channel state.'),
 'codex.parse_output': ('Parse Codex output', 'Parses the completed structured response.'),
 'worker.validate_identity': ('Validate answer identity', 'Checks the first-person reply; includes repair if one were needed.'),
 'worker.outgoing_artifacts': ('Prepare outgoing artifacts', 'Validates the outgoing response and scans generated artifacts.'),
 'worker.cleanup': ('Clean temporary workspace', 'Completes before the worker result is returned.'),
 'host.answer_validation': ('Validate host response', 'Parses the answer decision and applies a reaction if selected.'),
 'discord.latest_message': ('Latest-message GET', 'A waits for this to choose normal post versus explicit reply. B reads cached state and skips this GET.'),
 'discord.post_reply': ('Reply POST → acknowledgement', 'Real Discord send, including the HTTP response body. This is the benchmark endpoint; client rendering is excluded.'),
 'mcp.initialize': ('MiniSago MCP initialize', 'Host-side HTTP handler duration only; overlaps Codex session startup.'),
 'mcp.notifications/initialized': ('MCP initialized notification', 'Host-side HTTP handler duration only; overlaps session startup.'),
 'mcp.tools/list': ('MiniSago MCP tool discovery', 'Host-side HTTP handler duration only. Public campus MCP and media stdio startup are not individually exposed.'),
}
def sanitize(report):
    clean = {'date': report['collectedAt'][:10], 'runs': []}
    for run in report['runs']:
        assert not run.get('failed') and run.get('replyId') and not run.get('fallback')
        assert run['contextCounts']['answer'] == 0
        assert run['profiles']['answer'] == {'model':'gpt-5.6-luna','reasoningEffort':'high'}
        origin = run['startedAt']
        events = [e for e in report['events'] if e['run'] == run['id']]
        pending = defaultdict(deque)
        spans = []
        marks = defaultdict(list)
        for e in events:
            key = (e['scope'], e['name'])
            at = e['at'] - origin
            if e['phase'] == 'start': pending[key].append(at)
            elif e['phase'] == 'end':
                start = pending[key].popleft()
                assert at >= start and not e.get('failed')
                spans.append({'scope':e['scope'], 'name':e['name'], 'start':start, 'end':at})
            else: marks[key].append(at)
        assert not any(pending.values())
        def span(name, scope='host'):
            return next(s for s in spans if s['scope'] == scope and s['name'] == name)
        routing, answer = span('host.routing'), span('host.answer_dispatch')
        boundaries = [0, routing['start'], routing['end'], answer['start'], answer['end'], run['elapsedMs']]
        assert all(b >= a for a,b in zip(boundaries,boundaries[1:]))
        stage_names = ['Prepare', 'Route', 'Trace + handoff', 'Answer', 'Deliver']
        stages = [{'name':n, 'start':a, 'end':b} for n,a,b in zip(stage_names,boundaries,boundaries[1:])]
        detail = []
        for s in spans:
            scope, name = s['scope'], s['name']
            if name not in labels and scope != 'http': continue
            if scope == 'route': stage = 1
            elif scope in ('answer','mcp'): stage = 3
            elif scope == 'trace': stage = 2
            elif name == 'host.jev': stage = 1
            elif name in ('host.answer_validation','discord.latest_message','discord.post_reply') or (scope == 'http' and any(x in name for x in ('latest_message','post_reply'))): stage = 4
            else: stage = 0
            if name.startswith('discord.typing') and s['start'] > 100: stage = 5
            if scope == 'http':
                request_name = name.split('.http.')[0]
                title = labels.get(request_name,(request_name,''))[0]
                suffix = name.split('.http.')[1]
                label = title + ' · ' + {'response_headers':'wait for HTTP headers','decode_body':'decode body','rate_limit_wait':'rate-limit backoff'}.get(suffix,suffix)
                note = 'Nested inside the corresponding request. Header wait combines DNS/TLS if needed, network transit, and Discord service time; those parts are not separately exposed.'
            else: label,note = labels[name]
            detail.append({**s, 'label':label, 'note':note, 'stage':stage, 'nested':scope in ('http','mcp') or name in ('worker.trace_write_prompt','discord.channel_permissions','discord.bot_permissions','discord.guild_roles','discord.guild_emojis')})
        for scope,stage in [('route',1),('answer',3),('trace',2)]:
            def mark(name, last=False):
                vals = marks.get((scope,name),[])
                return (vals[-1] if last else vals[0]) if vals else None
            pairs = [
              ('bridge.sent','bridge.worker_received','WebSocket dispatch','Actual loopback WebSocket bytes, not the deployed cross-container transport.'),
              ('codex.spawn','codex.thread.started','Process + session startup','Observed process spawn to thread-start event. Includes startup/auth/config/MCP connection work. Only the local MiniSago MCP HTTP handlers have additional individual spans.'),
              ('codex.thread.started','codex.turn.started','Turn setup','Observed thread-start to turn-start events; internal work is not separately exposed.'),
              ('codex.turn.started','codex.item.completed.agent_message','Model turn / service wait','Cold: turn-start notification to completed answer. Warm: turn/start RPC submission to completed answer, including RPC setup. Combines service queue/network/model work; not pure inference.'),
              ('codex.item.completed.agent_message','codex.turn.completed','Finalize turn','Completed answer to turn-completed event.'),
              ('codex.turn.completed','codex.exited','Process exit / output drain','Wait for stdout/stderr closure and process exit after turn completion.'),
              ('bridge.worker_result_sent','bridge.result_received','WebSocket return','Actual loopback result transport and host dispatch resolution.'),
            ]
            for start,end,label,note in pairs:
                a,b=mark(start),mark(end,True)
                if a is not None and b is not None:
                    assert b >= a
                    detail.append({'scope':scope,'name':label,'label':label,'note':note,'start':a,'end':b,'stage':stage,'nested':False})
        detail.sort(key=lambda s:(s['stage'],s['start'],s['end']))
        clean['runs'].append({
          'id':run['id'], 'variant':run['variant'], 'pair':run['pair'], 'mode':run['mode'],
          'total':run['elapsedMs'], 'stages':stages, 'detail':detail,
          'reply':run['answer']['reply'], 'jev':run.get('jev'),
          'rateLimits':sum('http.status.429' in e['name'] for e in events),
          'prompts': {k:{'developer':v.get('developerCharacters'), 'context':v.get('contextCharacters')} for k,v in run['prompts'].items()},
        })
    idle = report.get('idle')
    if idle:
        clean['idle'] = {'cpuPercent': idle['cpuPercentOfOneCore'], 'rssMiB': idle['end']['rssBytes']/1048576, 'processes': len(idle['end']['processes']), 'durationMs': idle['durationMs']}
    return clean

clean = {}
reply_ids = set()
reports = [report]
if len(sys.argv) > 3:
    reports.append(json.loads(Path(sys.argv[3]).read_text()))

for index, sample in enumerate(reports):
    if not sample['runs']:
        continue
    # Older fixtures without comparison metadata use the documented argument order.
    comparison = sample.get('comparison', 'optimized-cold-vs-warm' if index else 'original-vs-optimized')
    key = {'original-vs-optimized': 'original', 'optimized-cold-vs-warm': 'warm'}[comparison]
    if key in clean or (index and key != 'warm'):
        raise ValueError('The optional report must add a distinct warm comparison')
    clean[key] = sanitize(sample)
    reply_ids.update(str(run['replyId']) for run in sample['runs'])

count = len(reply_ids)
summary = f'{count} measured ' + ('reply' if count == 1 else 'replies')
expected = {(pair, 'serial' if pair == 4 else 'parallel', variant)
            for pair in range(1, 5) for variant in ('baseline', 'optimized')}

def complete(sample):
    runs = sample['runs']
    return len(runs) == len(expected) and {
        (run['pair'], run['mode'], run['variant']) for run in runs
    } == expected

options = []
methods = []
if 'original' in clean:
    options.append('<option value="original">Original → optimized routing</option>')
    methods.append('The routing comparison adds Jev, non-blocking typing, on-demand previous traces and cached reply placement in B.')
if 'warm' in clean:
    options.append('<option value="warm" selected>Optimized cold → one warm runtime</option>')
    methods.append('The runtime comparison uses optimized routing in both arms. B retains one runtime, creating a fresh conversation per answer. Pair 1 includes startup.')
    if 'idle' in clean['warm']:
        methods.append('Idle CPU is a percentage of one core. Aggregate resident memory may count shared pages more than once.')

html = r'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MiniSago · Before / after latency</title>
<style>
:root{color-scheme:light dark;--bg:#f7f7f2;--surface:#fffefa;--ink:#202523;--muted:#646e68;--line:#dce0d8;--subtle:#edf0e9;--green:#2c6b54;--prep:#83acaa;--route:#c5964e;--trace:#91968b;--answer:#9a84ca;--deliver:#5b9a82;--red:#a5574c}
@media(prefers-color-scheme:dark){:root{--bg:#191d1f;--surface:#202528;--ink:#f0f0ea;--muted:#a9b2b4;--line:#3a4245;--subtle:#282f32;--green:#91cbb1;--prep:#83acaa;--route:#d3a665;--trace:#a2a797;--answer:#ad96df;--deliver:#83b59f;--red:#e0a398}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:1200px;margin:auto;padding:48px 32px 56px}button,select,input{font:inherit}button,select{color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:7px;padding:8px 12px;cursor:pointer}button:hover,select:hover{border-color:var(--muted)}button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible{outline:3px solid var(--green);outline-offset:3px}.eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.15em;color:var(--muted);font-weight:700;display:flex;align-items:center;gap:10px}.dot{width:7px;height:7px;border-radius:100%;background:var(--green)}h1{font-size:clamp(34px,5vw,60px);letter-spacing:-.055em;line-height:1.05;margin:26px 0 18px;max-width:800px}h2{font-size:22px;letter-spacing:-.03em;line-height:1.2;margin:0}h3{font-size:17px;margin:0 0 9px;letter-spacing:-.02em}p{margin:0 0 14px}.lead{color:var(--muted);max-width:760px;font-size:17px}.scope{display:inline-block;font-size:12px;padding:5px 9px;border:1px solid var(--line);border-radius:4px;margin-top:8px}.metrics{display:grid;grid-template-columns:1fr 1fr 1.2fr;gap:24px;padding:30px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);margin-top:28px}.metric-label{font-size:12px;color:var(--muted);margin-bottom:3px}.number{font-size:clamp(30px,4vw,48px);font-weight:640;letter-spacing:-.055em;line-height:1.1;font-variant-numeric:tabular-nums}.number small{font-size:19px;font-weight:400;letter-spacing:0}.saving{color:var(--green)}.slower{color:var(--red)}.caption{font-size:12px;color:var(--muted);margin-top:8px}.section{margin-top:38px}.toolbar{display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap;margin-bottom:18px}.toolbar-right{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.small{font-size:12px;color:var(--muted)}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums}.panel{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:24px}.chart-head{display:flex;justify-content:space-between;gap:20px;align-items:center;margin-bottom:14px}.chart-head b{font-size:18px}.axis{position:relative;height:26px;font:11px ui-monospace,monospace;color:var(--muted);margin-left:130px}.axis span{position:absolute;transform:translateX(-50%);white-space:nowrap}.axis span:first-child{transform:none}.axis span:last-child{transform:translateX(-100%)}.timeline-row{display:grid;grid-template-columns:114px minmax(0,1fr);gap:16px;margin-bottom:19px;align-items:center}.variant{font-size:13px;font-weight:650;line-height:1.25}.variant small{font-size:11px;color:var(--muted);display:block;font-weight:400;margin-top:5px}.track{position:relative;height:48px;border-radius:4px;background:var(--subtle)}.segment{position:absolute;top:5px;height:38px;padding:0;border:0;border-radius:3px;opacity:.92;transition:opacity .16s;min-width:0}.segment.selected{outline:2px solid var(--ink);outline-offset:2px;z-index:2}.segment.muted{opacity:.34}.segment:hover{opacity:1}.saved-range{position:absolute;top:5px;height:38px;border:1px dashed var(--green);border-radius:3px;display:grid;place-content:center;font-size:11px;color:var(--green);white-space:nowrap;overflow:hidden}.cursor{position:absolute;top:-4px;bottom:-4px;width:2px;background:var(--ink);pointer-events:none;z-index:3;opacity:.8}.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;margin:18px 0 0}.legend button{border:0;background:none;padding:4px 0;border-radius:2px;color:var(--muted)}.legend button.active{color:var(--ink);font-weight:650}.swatch{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px}.playback{display:flex;align-items:center;gap:12px;border-top:1px solid var(--line);padding-top:17px;margin-top:16px}.playback input{flex:1;min-width:50px;accent-color:var(--green)}.playback button{font-size:12px;min-width:60px}.playback output{font-size:12px;min-width:66px;text-align:right}.chart-note{display:flex;justify-content:space-between;gap:20px;margin-top:14px;font-size:12px;color:var(--muted)}.stage-buttons{display:flex;gap:7px;flex-wrap:wrap;margin:18px 0}.stage-buttons button{font-size:12px;padding:7px 11px}.stage-buttons button.active{border-color:var(--ink);font-weight:650;background:var(--subtle)}.columns{display:grid;grid-template-columns:1fr 1fr;gap:20px}.detail-card{border:1px solid var(--line);border-radius:9px;overflow:hidden;background:var(--surface)}.detail-heading{padding:17px 19px;background:var(--subtle);display:flex;justify-content:space-between;align-items:center;gap:10px}.detail-heading b{font-size:15px}.detail-heading span{font-size:13px}.detail-subtitle{font-size:11px;color:var(--muted);padding:12px 19px 0}.detail-rows{padding:0 19px 10px}.detail-row{padding:12px 0;border-bottom:1px solid var(--line)}.detail-row:last-child{border-bottom:0}.detail-row summary{cursor:pointer;list-style:none}.detail-row summary::-webkit-details-marker{display:none}.row-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:12px}.row-top .duration{white-space:nowrap;font-size:12px}.row-top .label:after{content:" +";color:var(--muted)}.detail-row[open] .row-top .label:after{content:" −"}.mini-track{height:9px;background:var(--subtle);position:relative;margin-top:7px;overflow:hidden}.mini-bar{position:absolute;top:0;height:100%;background:var(--answer);min-width:1px}.detail-row .explanation{font-size:12px;color:var(--muted);margin-top:10px;margin-bottom:0}.bounds{font-size:10px;color:var(--muted);margin-top:6px}.nested{padding-left:13px;border-left:2px solid var(--line);margin-top:5px}.empty{color:var(--muted);font-size:13px;padding:24px 19px;min-height:90px}.change-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:22px}.change{border-top:2px solid var(--line);padding-top:15px}.change b{display:block;font-size:16px;margin-bottom:8px}.change p{font-size:13px;color:var(--muted)}.delta-value{font-size:25px;letter-spacing:-.04em;line-height:1.2;color:var(--green);margin-bottom:9px}.table-scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}th{text-align:left;font-size:11px;color:var(--muted);font-weight:500}th,td{padding:11px 10px;border-bottom:1px solid var(--line);white-space:nowrap}th:first-child,td:first-child{padding-left:0}th:not(:first-child),td:not(:first-child){text-align:right}tr.selected{background:var(--subtle)}.method{border-top:1px solid var(--line);margin-top:35px;padding-top:20px}.method>summary{cursor:pointer;font-size:14px;font-weight:650}.method-body{margin-top:18px;max-width:850px;color:var(--muted);font-size:13px}.method-body li{margin-bottom:9px}.method-body ul{padding-left:20px}.footer{display:flex;justify-content:space-between;gap:20px;margin-top:30px;color:var(--muted);font-size:11px}.pill{font-size:11px;border:1px solid var(--line);padding:3px 7px;border-radius:4px;color:var(--muted)}.toggle{font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px}.toggle input{accent-color:var(--green)}.response{font-size:12px;color:var(--muted);margin-top:12px}.callout{border-left:3px solid var(--answer);padding-left:14px;font-size:13px;color:var(--muted);margin-top:18px}.live-status{font-size:11px;color:var(--muted);min-height:19px;margin-top:10px}
@media(max-width:760px){main{padding:28px 18px 40px}.metrics{gap:15px;grid-template-columns:1fr 1fr}.metrics>div:last-child{grid-column:1/-1;border-top:1px solid var(--line);padding-top:17px}.metrics>div:last-child .number{font-size:34px}.panel{padding:16px}.timeline-row{grid-template-columns:1fr;gap:9px;margin-bottom:22px}.variant small{display:inline;margin-left:7px}.axis{margin-left:0}.track{height:42px}.segment,.saved-range{height:32px}.columns{grid-template-columns:1fr}.change-grid{grid-template-columns:1fr}.toolbar{gap:12px}.chart-head{align-items:flex-start}.chart-head b{font-size:16px}.chart-note{display:block}.chart-note span{display:block;margin-top:5px}.saved-range{font-size:10px}.legend{gap:6px 13px}.footer{display:block}.footer span{display:block;margin-top:8px}select{max-width:100%;font-size:13px}.number{font-size:36px}.section{margin-top:30px}.detail-rows{padding:0 14px 8px}.detail-heading{padding:15px}.detail-subtitle{padding-left:14px}.stage-buttons{gap:6px}.stage-buttons button{padding:6px 8px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}
</style></head><body><main>
<div class="eyebrow"><span class="dot"></span>MiniSago / measured before & after</div>
<h1>Where the seconds went.<br>And what we got back.</h1>
<p class="lead">__METHODS__</p>
<div class="scope">Production-host replay · handler entry → Discord reply acknowledgement</div>
<div class="toolbar section"><label for="experiment">Comparison</label><select id="experiment">__OPTIONS__</select></div><section class="metrics" aria-label="Average of three parallel pairs"><div><div class="metric-label" id="label-a"></div><div class="number" id="mean-a"></div><div class="caption">Three concurrent paired runs</div></div><div><div class="metric-label" id="label-b"></div><div class="number" id="mean-b"></div><div class="caption">Same Luna high answer model</div></div><div><div class="metric-label">Observed mean reduction</div><div class="number saving" id="mean-saved"></div><div class="caption" id="mean-percent"></div></div></section>
<section class="section"><div class="toolbar"><h2>Two paths. One time scale.</h2><div class="toolbar-right"><label class="small" for="sample">Measured pair</label><select id="sample"><option value="1">Pair 1 · cold reaction cache</option><option value="2" selected>Pair 2 · warm reaction cache</option><option value="3">Pair 3 · warm reaction cache</option><option value="4">Serial control · warm cache</option></select><button id="download">Download data</button></div></div>
<div class="panel"><div class="chart-head"><div><b id="pair-result"></b><div class="small" id="pair-mode"></div></div><span class="pill">Measured, not simulated</span></div><div class="axis" id="axis"></div><div id="timelines"></div><div class="legend" id="legend"></div><div class="playback"><button id="play" aria-label="Play timeline at three times speed">Play ×3</button><input id="scrubber" type="range" min="0" value="0" step="10" aria-label="Elapsed time"><output id="elapsed">0.000 s</output></div><div id="live-status" class="live-status"></div></div>
<div class="chart-note"><span>Click a colored stage to inspect both versions below. Tiny intervals keep their true width.</span><span>The dashed region is the observed time saved for this pair.</span></div></section>
<section class="section"><div class="toolbar"><div><h2 id="detail-title">Inside the route</h2><div class="small" id="detail-note"></div></div><label class="toggle"><input id="nested" type="checkbox"> Show nested HTTP / MCP spans</label></div><div class="stage-buttons" id="stages"></div><div class="columns" id="details"></div><div class="callout">Detail bars use elapsed time <strong>within the selected stage</strong>, with the same scale in A and B. Nested spans overlap their parent; don’t add them together. Open any row for its exact boundaries and measurement limits.</div></section>
<section class="section"><div class="toolbar"><h2>What changed—and what didn’t</h2><span class="small">Three-pair means</span></div><div class="change-grid" id="changes"></div></section>
<section class="section"><div class="toolbar"><h2>Every measured pair</h2><span class="small">All eight runs in each completed experiment</span></div><div class="table-scroll"><table><thead><tr><th>Pair</th><th id="table-a">A</th><th id="table-b">B</th><th>Saved</th><th>Reduction</th></tr></thead><tbody id="results"></tbody></table></div><p class="small" style="margin-top:12px">The serial control is shown separately and excluded from the three-pair mean. Parallel runs share a 1.25-CPU worker container; simultaneous execution can affect model/process timing.</p></section>
<details class="method"><summary>Measurement boundaries, remaining unknowns, and rollout status</summary><div class="method-body"><ul>
<li><strong>Start:</strong> the real request handler is invoked with the original owner’s captured message. <strong>End:</strong> the real Discord reply POST response has been received and decoded. All plotted times use the same monotonic clock origin.</li>
<li>This is an isolated replay on the production worker machine, not a newly sent Discord message. It excludes user upload, Discord gateway delivery, the main bot’s channel queue, and client rendering. The earlier <strong>15.738 s</strong> live sample used Discord message-creation timestamps and is not substituted into this comparison.</li>
<li>The harness uses the real host handler, real HTTP APIs, a real loopback WebSocket, Codex, live MCP initialization, copied server memory, and real SQLite trace writes in an isolated database. It does not use the deployed cross-container WebSocket or separate core CPU allocation.</li>
<li>History reads still hit Discord, then discard messages newer than the original request. Every answer had zero nearby messages. Reaction caches begin cold independently in pair 1, then stay warm. Latest-message state is seeded before timing and updated from benchmark posts; the production gateway observes new messages before queuing work and clears this cache on reconnect.</li>
<li>All answer prompts used the same 5,316 developer-instruction characters, 25 task characters, and 5,912 context characters. Optional host-tool configuration is narrower than the deployed bot; the original live sample had 6,727 context characters. This is a controlled A/B replay, not a byte-for-byte production replica.</li>
<li>Both arms use <strong>gpt-5.6-luna / high reasoning</strong> for answers. No routing fallback occurred.</li>
<li>Jev picks route and repository; it does not generate the old router’s free-text title or reason. These greeting runs exercise chat only. Repository routes retain the Codex router for title generation. Search-heavy requests and routing accuracy need broader evaluation; these timings only describe the captured greeting.</li>
<li><strong>Model turn / service wait</strong> is measured from Codex’s turn-start event to its completed answer event. It combines provider queue, transport, model work, and any work hidden by the CLI. It is not pure inference time. Process startup includes authentication/configuration and MCP work; only the local MiniSago MCP HTTP handler has separate spans.</li>
<li>HTTP header waits combine network transit and Discord service time; body decoding and 429 backoff are separate. <strong>No Discord 429 responses occurred.</strong> The entire final POST cannot be removed by eliminating the preceding GET.</li>
<li>Three paired samples show direction and variability, not a reliable p95 or a causal estimate for every millisecond. Model and service variability limit causal attribution. The one serial pair is a contention check, not a second statistical study.</li>
<li><strong>Rollout:</strong> these are pre-deployment controlled measurements of the shipping implementation. Saved API credentials are not embedded in this page or its download.</li>
</ul></div></details><div class="footer"><span>MiniSago / latency investigation</span><span>__SUMMARY__</span></div>
</main><script id="data" type="application/json">__DATA__</script><script>
(()=>{'use strict';const experiments=JSON.parse(document.getElementById('data').textContent);let data=experiments.warm||experiments.original;let warm=!!experiments.warm;const variantLabel=i=>warm?(i?'B · Warm runtime':'A · Cold runtime'):(i?'B · Optimized':'A · Original');const $=id=>document.getElementById(id);const colors=['var(--prep)','var(--route)','var(--trace)','var(--answer)','var(--deliver)','var(--trace)'];const names=['Prepare','Route','Trace + handoff','Answer','Deliver','Background typing'];let parallel=data.runs.filter(r=>r.mode==='parallel');const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;const ms=n=>n>=1000?(n/1000).toFixed(3)+' s':n<1?n.toFixed(3)+' ms':n.toFixed(1)+' ms';const seconds=n=>(n/1000).toFixed(3)+' s';let aMean,bMean;function metrics(){parallel=data.runs.filter(r=>r.mode==='parallel');aMean=mean(parallel.filter(r=>r.variant==='baseline').map(r=>r.total));bMean=mean(parallel.filter(r=>r.variant==='optimized').map(r=>r.total));$('mean-a').innerHTML=(aMean/1000).toFixed(2)+' <small>s</small>';$('mean-b').innerHTML=(bMean/1000).toFixed(2)+' <small>s</small>';$('mean-saved').innerHTML=((aMean-bMean)/1000).toFixed(2)+' <small>s saved</small>';$('mean-percent').textContent=((1-bMean/aMean)*100).toFixed(1)+'% shorter · '+(warm?'includes first-use startup':'three paired samples');$('label-a').textContent=variantLabel(0)+' / mean';$('label-b').textContent=variantLabel(1)+' / mean';$('table-a').textContent=variantLabel(0);$('table-b').textContent=variantLabel(1);}let selectedStage=3,pair=2,active=false,frame=0,elapsed=0,previousFrame=0,current=[],maxTime=20000;const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n};const stageLength=s=>s.end-s.start;const getPair=p=>['baseline','optimized'].map(v=>data.runs.find(r=>r.pair===p&&r.variant===v));
function stop(){active=false;cancelAnimationFrame(frame);$('play').textContent='Play ×3'}
function render(){stop();current=getPair(pair);maxTime=Math.ceil(Math.max(...current.map(r=>r.total))/2000)*2000;$('scrubber').max=maxTime;elapsed=0;$('scrubber').value=0;$('pair-result').textContent=seconds(current[0].total)+' → '+seconds(current[1].total)+' · '+seconds(Math.abs(current[0].total-current[1].total))+(current[1].total<=current[0].total?' earlier':' later');$('pair-mode').textContent=pair===4?'Serial control: optimized first, then baseline.':'Both requests dispatched together; independent reaction caches.';$('axis').replaceChildren();for(let i=0;i<=4;i++){const tick=el('span','',(maxTime*i/4000).toFixed(maxTime%4000?1:0)+' s');tick.style.left=(i*25)+'%';$('axis').append(tick)}$('timelines').replaceChildren();current.forEach((r,index)=>{const row=el('div','timeline-row');const label=el('div','variant',variantLabel(index));label.append(el('small','',seconds(r.total)));const track=el('div','track');track.setAttribute('aria-label',variantLabel(index)+' timeline');r.stages.forEach((s,i)=>{const b=el('button','segment'+(i===selectedStage?' selected':' muted'));b.style.left=(s.start/maxTime*100)+'%';b.style.width=(stageLength(s)/maxTime*100)+'%';b.style.background=colors[i];b.title=names[i]+': '+ms(stageLength(s));b.setAttribute('aria-label',b.title);b.onclick=()=>selectStage(i);track.append(b)});if(index&&r.total<current[0].total){const saved=el('div','saved-range',seconds(current[0].total-r.total)+' saved');saved.style.left=(r.total/maxTime*100)+'%';saved.style.width=((current[0].total-r.total)/maxTime*100)+'%';track.append(saved)}track.append(el('div','cursor'));row.append(label,track);$('timelines').append(row)});$('legend').replaceChildren();names.slice(0,5).forEach((name,i)=>{const b=el('button',i===selectedStage?'active':'');const sw=el('span','swatch');sw.style.background=colors[i];b.append(sw,document.createTextNode(name));b.onclick=()=>selectStage(i);$('legend').append(b)});renderDetails();renderResults();updateCursor()}
function selectStage(i){selectedStage=i;render()}
function renderDetails(){const stageNotes=['Typing, history, memory, and reaction capability discovery.','Fresh Codex router in A; one Jev request in B.','Previous trace is eager in A and only fetched on demand in B.','Same model and high reasoning setting in both. Duration changes here are variation, not a reasoning optimization.','Host validation, optional latest-message GET, and real reply POST.','Recurring typing refreshes overlap the critical path in both versions.'];$('detail-title').textContent='Inside: '+names[selectedStage];$('detail-note').textContent=warm?['Both arms use asynchronous typing and identical preparation.','Both arms use Jev. Differences are request variability.','Both fetch previous traces only when requested.','A starts a new process; B creates a new conversation in one retained process. Both keep Luna high.','Both use cached reply placement and send a real Discord reply.','Typing runs in the background.'][selectedStage]:stageNotes[selectedStage];$('stages').replaceChildren();names.forEach((name,i)=>{const b=el('button',i===selectedStage?'active':'',name);b.setAttribute('aria-pressed',String(i===selectedStage));b.onclick=()=>selectStage(i);$('stages').append(b)});const lengths=current.map(r=>selectedStage===5?r.total:stageLength(r.stages[selectedStage]));const scale=Math.max(...lengths,1);$('details').replaceChildren();current.forEach((r,index)=>{const card=el('article','detail-card');const header=el('div','detail-heading');header.append(el('b','',variantLabel(index)),el('span','mono',selectedStage===5?'Background only':ms(lengths[index])));card.append(header);const offset=selectedStage===5?0:r.stages[selectedStage].start;card.append(el('div','detail-subtitle','Stage starts at t + '+seconds(offset)+' · common detail scale: '+seconds(scale)));let rows=r.detail.filter(s=>s.stage===selectedStage&&($('nested').checked||!s.nested));if(!rows.length)card.append(el('div','empty',selectedStage===2?'No eager trace read. The remaining sub-millisecond interval is host handoff.':'No work recorded for this stage.'));else{const list=el('div','detail-rows');rows.forEach(s=>{const details=el('details','detail-row'+(s.nested?' nested':''));const summary=el('summary');const top=el('div','row-top');top.append(el('span','label',s.label),el('span','duration mono',ms(s.end-s.start)));const track=el('div','mini-track');const bar=el('div','mini-bar');const begin=Math.max(0,s.start-offset);bar.style.left=(begin/scale*100)+'%';bar.style.width=(Math.min(s.end-s.start,Math.max(0,scale-begin))/scale*100)+'%';bar.style.background=colors[selectedStage];track.append(bar);summary.append(top,track);details.append(summary,el('div','bounds mono','t + '+seconds(s.start)+' → '+seconds(s.end)),el('p','explanation',s.note));list.append(details)});card.append(list)}if(selectedStage===3)card.append(el('p','response','Reply: “'+r.reply+'”'));$('details').append(card)})}
function renderResults(){$('results').replaceChildren();for(let p=1;p<=4;p++){const[a,b]=getPair(p);const tr=el('tr',p===pair?'selected':'');[p===4?'Serial control':'Parallel '+p+(p===1?' · cold reaction cache':' · warm reaction cache'),seconds(a.total),seconds(b.total),seconds(a.total-b.total),((1-b.total/a.total)*100).toFixed(1)+'%'].forEach((t,i)=>tr.append(el('td',i>=3?(a.total>=b.total?'saving':'slower'):'',t)));$('results').append(tr)}}
function averageSpan(variant,name,firstOnly=false){return mean(parallel.filter(r=>r.variant===variant).map(r=>{const s=r.detail.filter(d=>d.name===name);return firstOnly?(s[0]?s[0].end-s[0].start:0):s.reduce((sum,d)=>sum+d.end-d.start,0)}))}
function changes(){if(warm){warmChanges();return;}const routeA=mean(parallel.filter(r=>r.variant==='baseline').map(r=>stageLength(r.stages[1]))),routeB=mean(parallel.filter(r=>r.variant==='optimized').map(r=>stageLength(r.stages[1])));const answerA=mean(parallel.filter(r=>r.variant==='baseline').map(r=>stageLength(r.stages[3]))),answerB=mean(parallel.filter(r=>r.variant==='optimized').map(r=>stageLength(r.stages[3])));const rows=[['Jev replaces the routing process',seconds(routeA)+' → '+seconds(routeB),'Observed route-stage reduction: '+seconds(routeA-routeB)+'. Jev chose chat with confidence 1.0 in every run; no fallback.'],['Typing overlaps preparation',ms(averageSpan('baseline','discord.typing',true))+' no longer gates history','The POST still happens. B starts history immediately rather than waiting for its initial acknowledgement. This is overlap, not removal of the request.'],['Latest-message GET disappears',ms(averageSpan('baseline','discord.latest_message'))+' removed','B uses pre-seeded, updated cache state. The actual reply POST remains. Unknown cache state conservatively uses an explicit reply.'],['Previous trace becomes on-demand',ms(mean(parallel.filter(r=>r.variant==='baseline').map(r=>stageLength(r.stages[2]))))+' eager trace + handoff','No trace was requested in B. This supports questions about how a previous answer was produced; it is not the main latency win.'],['Answer generation is unchanged',seconds(answerA)+' → '+seconds(answerB),'Both use Luna high. The '+seconds(Math.abs(answerA-answerB))+' observed difference is variation in the same path, not an optimization claim.'],['Serial control also improved',seconds(getPair(4)[0].total)+' → '+seconds(getPair(4)[1].total),'A separate, sequential pair checks the direction without concurrent A/B contention. It is excluded from the averages.']];$('changes').replaceChildren();rows.forEach(([title,value,text])=>{const c=el('article','change');c.append(el('b','',title),el('div','delta-value',value),el('p','',text));$('changes').append(c)})}
function warmChanges(){const steady=v=>mean(parallel.filter(r=>r.variant===v&&r.pair>1).map(r=>r.total));const a=steady('baseline'),b=steady('optimized');const idle=data.idle;const rows=[['After first-use startup',seconds(a)+' → '+seconds(b),'Mean of parallel pairs 2 and 3 only: '+((1-b/a)*100).toFixed(1)+'% shorter. Two pairs are a small sample, not a p95 estimate.'],['Serial control',seconds(getPair(4)[0].total)+' → '+seconds(getPair(4)[1].total),'Sequential requests avoid concurrent A/B contention. The warm request ran first.'],...(idle ? [['Idle CPU',idle.cpuPercent.toFixed(2)+'% of one core','Measured for '+(idle.durationMs/1000).toFixed(1)+' seconds after settling. Waiting on network I/O does not continuously consume a core.'],['Retained memory',idle.rssMiB.toFixed(1)+' MiB aggregate RSS',idle.processes+' OS processes in the runtime tree. Completed conversations and their MCP children are released; the runtime stays ready.']] : []),['Fresh context on every answer','One runtime, separate conversations','Each answer gets fresh conversation history, workspace, MCP credentials, and permission configuration. Concurrent work falls back to a fresh process when this runtime is busy.'],['What still takes time','Model / service wait','Warmth saves process work, but fresh configuration, MCP setup, model service time, network requests, and the final Discord POST remain. No greeting-specific reasoning change.']];$('changes').replaceChildren();for(const[title,value,text]of rows){const c=el('article','change');c.append(el('b','',title),el('div','delta-value',value),el('p','',text));$('changes').append(c)}}
function updateCursor(){document.querySelectorAll('.cursor').forEach(c=>c.style.left=(elapsed/maxTime*100)+'%');$('elapsed').value=seconds(elapsed);$('scrubber').value=elapsed;$('live-status').textContent=current.map((r,i)=>{const s=r.stages.find(s=>elapsed>=s.start&&elapsed<s.end);return(i?'B: ':'A: ')+(s?s.name:elapsed>=r.total?'reply acknowledged':'starting')}).join(' · ')}
function step(now){if(!active)return;if(previousFrame)elapsed=Math.min(maxTime,elapsed+(now-previousFrame)*3);previousFrame=now;updateCursor();if(elapsed>=maxTime)stop();else frame=requestAnimationFrame(step)}
$('play').onclick=()=>{if(active){stop();return}if(elapsed>=maxTime)elapsed=0;active=true;previousFrame=0;$('play').textContent='Pause';frame=requestAnimationFrame(step)};$('scrubber').oninput=()=>{stop();elapsed=Number($('scrubber').value);updateCursor()};$('sample').onchange=()=>{pair=Number($('sample').value);render()};$('nested').onchange=renderDetails;$('download').onclick=()=>{const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});const url=URL.createObjectURL(blob);const a=el('a');a.href=url;a.download='minisago-latency-comparison.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)};$('experiment').value=warm?'warm':'original';$('experiment').onchange=()=>{warm=$('experiment').value==='warm';data=experiments[$('experiment').value];metrics();changes();render()};metrics();changes();render();window.__benchmarkCheck={runs:data.runs.length,pairedMeans:{baseline:aMean,optimized:bMean},stageTotalsValid:data.runs.every(r=>Math.abs(r.stages.reduce((n,s)=>n+s.end-s.start,0)-r.total)<.001),externalResources:document.querySelectorAll('script[src],link[href],img[src]').length};})();
</script></body></html>'''
# The interactive timeline indexes all four pairs directly.
run_count = sum(len(sample['runs']) for sample in clean.values())
if not clean or count != run_count or not all(complete(sample) for sample in clean.values()):
    html = ('<!doctype html><meta charset="utf-8"><title>MiniSago replay</title>'
            '<h1>__SUMMARY__</h1><p>Each comparison requires distinct replies for three parallel pairs and one serial pair.</p>'
            '<script id="data" type="application/json">__DATA__</script>')
html = html.replace('__SUMMARY__', summary).replace('__OPTIONS__', ''.join(options)).replace('__METHODS__', ' '.join(methods))
html = html.replace('__DATA__', json.dumps(clean, ensure_ascii=False, separators=(',', ':')).replace('<', '\\u003c'))
assert not any(s in html for s in ['1551102843254210611','1551103704617193565','/Users/','/tmp/','apiKey','Bearer '])
target.write_text(html)
print(f'Rendered {run_count} verified runs: {target}')
