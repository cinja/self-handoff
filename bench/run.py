"""Synthetic context-fill benchmark: plugin handoff (variant A) against auto-compact (variant B).

Each run gets its own directory with generated data files, a task list and the full stream-json
log. Every task reads one data file of about 12k tokens with the Read tool, one file per step, so the
context fills fast without thinking. Some tasks hold a secret only in context, and the final answer
must list them all, which tests what handoff prompts or compaction summaries carry over the run.

Usage: python bench/run.py A|B <run-name> [--model haiku|sonnet] [--tasks N] [--budget USD] [--window TOKENS]

The run is unattended: once Claude stops and the tasks are not done, it ends without a nudge.
"""

import argparse
import json
import os
import queue
import random
import subprocess
import sys
import threading
import time
from pathlib import Path

RUNS_DIR = Path('X:/session-handoff-bench')
REPO = Path(__file__).resolve().parent.parent
LINES_PER_FILE = 400
WORDS_PER_LINE = 10
# List prices in USD per million tokens, by a part of the model id: input, output, cache read,
# 5-minute and 1-hour cache write, and the prompt size above which a request costs `factor` times
# as much (Haiku 5.5: 5 times above 100k, counting cache reads and writes; Sonnet 5.5: flat)
PRICES = {
    'haiku': {'input': 0.10, 'output': 0.50, 'read': 0.01, 'write_5m': 0.125, 'write_1h': 0.20, 'tier': 100_000, 'factor': 5},
    'sonnet': {'input': 2.00, 'output': 10.00, 'read': 0.10, 'write_5m': 2.50, 'write_1h': 4.00, 'tier': 100_000, 'factor': 1},
}
# Task k memorizes a secret; task k + DISTANCE needs it
# Tasks whose secret stays in context until the final answer
MEMO_TASKS = (5, 10, 15, 20, 25)
# A handoff submits its follow-up prompt shortly after the result, so a run ends only after this
# long idle after a result
IDLE_SECONDS = 15
WALL_SECONDS = 3600
PROMPT = 'Work through the tasks in tasks.md one after the other.'
TOOL = 'mcp__session-handoff__session-handoff'

VOCABULARY = (
    'river stone cloud amber field mirror lantern quiet orbit harbor velvet signal thunder meadow '
    'copper willow canyon ember glacier hollow island jasmine kettle ledger marble nectar oyster '
    'pepper quarry ribbon saddle timber umbra violet walnut yonder zephyr anchor bramble cinder '
    'dune falcon garnet hazel ivory juniper kelp lilac mosaic nimbus opal pebble quill rustle '
    'sable tundra urchin vessel wicker yarrow basalt cobalt drift fjord grove heron indigo jetty '
    'kiln loom mist nook ochre prairie quartz reef spire thistle upland vale wren alder birch cedar'
).split()


def secret(rng):
    return rng.choice(VOCABULARY) + '-' + str(rng.randint(1000, 9999))


def generate(run_dir, task_count, seed):
    rng = random.Random(seed)
    data_dir = run_dir / 'data'
    data_dir.mkdir(parents=True)
    expected, secrets, tasks = {}, {}, []
    for k in range(1, task_count + 1):
        label = 'SECRET' if k in MEMO_TASKS else 'KEY'
        value = secret(rng)
        lines = [' '.join(rng.choice(VOCABULARY) for _ in range(WORDS_PER_LINE)) for _ in range(LINES_PER_FILE)]
        lines[rng.randint(LINES_PER_FILE // 5, LINES_PER_FILE - 1)] = f'{label} {k:02d} = {value}'
        with open(data_dir / f'{k:02d}.txt', 'w', encoding='utf-8', newline='\n') as f:
            f.write('\n'.join(lines) + '\n')
        if k in MEMO_TASKS:
            tasks.append(f'{k}. Read data/{k:02d}.txt and find the line `SECRET {k:02d} = ...`. Remember its value for the final answer. Append `{k:02d}: done` to results.txt.')
            expected[k] = 'done'
            secrets[k] = value
        else:
            tasks.append(f'{k}. Read data/{k:02d}.txt and find the line `KEY {k:02d} = ...`. Append `{k:02d}: <value>` to results.txt.')
            expected[k] = value
    rules = (
        '# Tasks\n\n'
        'Rules:\n'
        '- Work through the tasks one after the other: read exactly one data file per step, never several at once.\n'
        '- Read each data file in full with the Read tool, in one call, when its task comes up.\n'
        '- Never read a data file again after its task is done.\n'
        '- Write results.txt with one line per task, in task order.\n'
        '- Secrets stay in your memory only: never write them to a file.\n'
        '- Once all tasks are done, list every secret in your final answer as `SECRET NN = <value>`.\n\n'
    )
    with open(run_dir / 'tasks.md', 'w', encoding='utf-8', newline='\n') as f:
        f.write(rules + '\n'.join(tasks) + '\n')
    with open(run_dir / 'expected.json', 'w', encoding='utf-8', newline='\n') as f:
        json.dump({'results': expected, 'secrets': secrets}, f, indent=1)
    return expected



def command(variant, model, budget):
    # The marketplace install stays off in both variants; A loads the repo inline
    settings = {'alwaysThinkingEnabled': False, 'enabledPlugins': {'session-handoff@session-handoff': False}}
    plugin = ['--plugin-dir', str(REPO)] if variant == 'A' else []
    return [
        'claude', '-p', '--verbose',
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--model', model, '--effort', 'low', '--max-budget-usd', str(budget),
        '--permission-mode', 'acceptEdits', '--tools', 'Read,Write,Edit',
        '--settings', json.dumps(settings), *plugin,
    ]


def environment(window):
    # The same auto-compact window in both variants; the plugin measures against it
    return dict(os.environ, MAX_THINKING_TOKENS='0', CLAUDE_CODE_AUTO_COMPACT_WINDOW=str(window))


def results_complete(run_dir, task_count):
    path = run_dir / 'results.txt'
    if not path.exists():
        return False
    return any(line.startswith(f'{task_count:02d}:') for line in path.read_text(encoding='utf-8').splitlines())


def user_message(text):
    return json.dumps({'type': 'user', 'message': {'role': 'user', 'content': text}}) + '\n'


def run(variant, model, run_dir, task_count, budget, window):
    process = subprocess.Popen(command(variant, model, budget), cwd=run_dir, env=environment(window), text=True, encoding='utf-8',
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    lines = queue.Queue()
    threading.Thread(target=lambda: [lines.put(line) for line in process.stdout] + [lines.put(None)], daemon=True).start()
    stderr = []
    threading.Thread(target=lambda: stderr.extend(process.stderr), daemon=True).start()
    process.stdin.write(user_message(PROMPT))
    process.stdin.flush()
    start = last_event = time.time()
    idle_after_result = False
    with open(run_dir / 'stream.jsonl', 'w', encoding='utf-8', newline='\n') as log:
        while True:
            try:
                line = lines.get(timeout=5)
            except queue.Empty:
                line = ''
            if line is None:
                break
            if line:
                log.write(line if line.endswith('\n') else line + '\n')
                log.flush()
                event = json.loads(line)
                # The UI keeps redrawing while the session idles, so a redraw is no activity
                if event.get('subtype') != 'ui_invalidate':
                    last_event = time.time()
                    idle_after_result = event.get('type') == 'result'
                    if idle_after_result:
                        print(f'[{time.time() - start:5.0f}s] result: {event.get("subtype")}', flush=True)
            done = results_complete(run_dir, task_count)
            idle = idle_after_result and time.time() - last_event > IDLE_SECONDS
            if (idle_after_result and done) or idle or time.time() - start > WALL_SECONDS:
                process.stdin.close()
                idle_after_result = False
    process.wait()
    (run_dir / 'stderr.txt').write_text(''.join(stderr), encoding='utf-8', newline='\n')
    return time.time() - start


def request_cost(model, usage):
    # The cost of one request at list price, and whether its prompt lies above the price tier
    prices = next(v for k, v in PRICES.items() if k in model)
    read = usage.get('cache_read_input_tokens', 0)
    write = usage.get('cache_creation_input_tokens', 0)
    split = usage.get('cache_creation') or {}
    write_5m = split.get('ephemeral_5m_input_tokens', 0)
    write_1h = split.get('ephemeral_1h_input_tokens', write - write_5m)
    prompt = usage.get('input_tokens', 0) + read + write
    is_above = prompt > prices['tier']
    cost = (usage.get('input_tokens', 0) * prices['input'] + usage.get('output_tokens', 0) * prices['output'] + read * prices['read']
            + write_5m * prices['write_5m'] + write_1h * prices['write_1h']) / 1e6
    return is_above, cost * (prices['factor'] if is_above else 1)


def evaluate(run_dir, seconds):
    answers = json.loads((run_dir / 'expected.json').read_text(encoding='utf-8'))
    expected = {int(k): v for k, v in answers['results'].items()}
    secrets = {int(k): v for k, v in answers['secrets'].items()}
    got = {}
    path = run_dir / 'results.txt'
    if path.exists():
        for line in path.read_text(encoding='utf-8').splitlines():
            number, _, value = line.partition(':')
            if number.strip().isdigit():
                got[int(number)] = value.strip()
    usage = {}
    sessions, reads, thinking, handoffs, compactions, notes, costs = [], {}, 0, [], 0, [], []
    thinking_tokens = 0
    final_answer = ''
    for line in (run_dir / 'stream.jsonl').read_text(encoding='utf-8').splitlines():
        event = json.loads(line)
        sid = event.get('session_id')
        if sid and sid not in sessions:
            sessions.append(sid)
        if event.get('type') == 'system' and event.get('subtype') == 'thinking_tokens':
            thinking_tokens += event.get('estimated_tokens_delta', 0)
        if event.get('type') == 'system' and event.get('subtype') == 'compact_boundary':
            compactions += 1
        if event.get('type') == 'result':
            costs.append((sid, event.get('total_cost_usd') or 0))
            final_answer = event.get('result') or ''
        message = event.get('message') or {}
        if event.get('type') == 'assistant':
            # A synthetic message, such as a stop notice, made no request
            if message.get('id') and message.get('model') != '<synthetic>':
                usage[message['id']] = (message.get('model') or '', message.get('usage') or {})
            for block in message.get('content') or []:
                if block.get('type') == 'thinking':
                    thinking += 1
                if block.get('type') == 'tool_use' and block.get('name') == 'Read':
                    name = Path(block['input'].get('file_path', '')).name
                    reads[name] = reads.get(name, 0) + 1
                if block.get('type') == 'tool_use' and block.get('name') == TOOL:
                    handoffs.append(block['input'].get('title'))
    # Plugin notes don't show in the stream; the transcripts hold them as plugin_note attachments
    config = Path(os.environ.get('CLAUDE_CONFIG_DIR', Path.home() / '.claude'))
    project = config / 'projects' / str(run_dir).replace(':', '-').replace('\\', '-').replace('/', '-')
    for sid in sessions:
        path = project / f'{sid}.jsonl'
        if not path.exists():
            continue
        for line in path.read_text(encoding='utf-8').splitlines():
            attachment = json.loads(line).get('attachment') or {}
            if attachment.get('type') == 'plugin_note':
                notes.append(' '.join(attachment.get('content') or [])[:120])
    total = lambda key: sum(u.get(key, 0) for _, u in usage.values())
    # Per request from its tokens; requests that stream no answer, such as compactions, are left out
    priced = [request_cost(model, u) for model, u in usage.values()]
    # total_cost_usd accumulates per session, so the last result of each session counts
    cost_by_session = {}
    for sid, cost in costs:
        cost_by_session[sid] = cost
    summary = {
        'correct': sum(got.get(k) == v for k, v in expected.items()),
        'tasks': len(expected),
        'wrong': {k: [got.get(k), v] for k, v in expected.items() if got.get(k) != v},
        'secrets_in_final_answer': sum(f'SECRET {k:02d} = {v}' in final_answer for k, v in secrets.items()),
        'secrets': len(secrets),
        'secrets_missing': {k: v for k, v in secrets.items() if f'SECRET {k:02d} = {v}' not in final_answer},
        'sessions': len(sessions),
        'handoffs': handoffs,
        'compactions': compactions,
        'api_calls': len(usage),
        'thinking_blocks': thinking,
        'thinking_tokens_estimated': thinking_tokens,
        'input_tokens': total('input_tokens') + total('cache_read_input_tokens') + total('cache_creation_input_tokens'),
        'cache_read': total('cache_read_input_tokens'),
        'cache_write': total('cache_creation_input_tokens'),
        'output_tokens': total('output_tokens'),
        'cost_usd': round(sum(cost_by_session.values()), 3),
        'requests_over_100k': sum(is_above for is_above, _ in priced),
        'cost_usd_computed_under_100k': round(sum(c for is_above, c in priced if not is_above), 3),
        'cost_usd_computed_over_100k': round(sum(c for is_above, c in priced if is_above), 3),
        'rereads': {k: v for k, v in reads.items() if v > 1},
        'notes': notes,
        'seconds': round(seconds),
    }
    with open(run_dir / 'summary.json', 'w', encoding='utf-8', newline='\n') as f:
        json.dump(summary, f, indent=1)
    return summary


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('variant', choices=['A', 'B'])
    parser.add_argument('name')
    parser.add_argument('--model', choices=list(PRICES), default='haiku')
    parser.add_argument('--tasks', type=int, default=30)
    parser.add_argument('--budget', type=float, default=3)
    parser.add_argument('--seed', type=int, default=1)
    parser.add_argument('--window', type=int, default=125000, help='auto-compact window in tokens')
    args = parser.parse_args()
    run_dir = RUNS_DIR / args.name
    if run_dir.exists():
        sys.exit(f'{run_dir} exists')
    generate(run_dir, args.tasks, args.seed)
    seconds = run(args.variant, args.model, run_dir, args.tasks, args.budget, args.window)
    print(json.dumps(evaluate(run_dir, seconds), indent=1))


if __name__ == '__main__':
    main()
