"""Git-backed work board for Canvas v2. Run with Python 3 on macOS or Linux."""

import argparse
import fcntl
import json
import os
import re
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from graphlib import TopologicalSorter
from pathlib import Path


PROJECT = Path(__file__).resolve().parents[1] / "docs" / "canvas-v2"
HISTORY = PROJECT / "implementation"
FIELDS = ("title", "scope", "change", "unit", "live", "perf")
TRANSITIONS = {
    "start": (("backlog",), "active"),
    "note": (("active", "blocked"), None),
    "block": (("active",), "blocked"),
    "resume": (("blocked",), "active"),
    "done": (("active",), "done"),
}


def required(record, key):
    value = record.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"缺少非空字段 {key}")
    return value


def keyed(records, pattern):
    result = {}
    for record in records:
        key = required(record, "id")
        if not re.fullmatch(pattern, key) or key in result:
            raise ValueError(f"无效或重复 ID {key}")
        result[key] = record
    return result


def state_after(events):
    state = "backlog"
    for event in events:
        action = required(event, "action")
        if action not in TRANSITIONS or state not in TRANSITIONS[action][0]:
            raise ValueError(f"不允许 {state} → {action}")
        required(event, "at")
        required(event, "message")
        if action == "start" or "owner" in event:
            required(event, "owner")
        if action == "done":
            for field in ("unit", "live", "perf"):
                required(event, field)
        state = TRANSITIONS[action][1] or state
    return state


def load():
    features = keyed(json.loads((PROJECT / "backlog.json").read_text()), r"F[0-9]{2,}")
    for feature in features.values():
        for field in ("title", "outcome"):
            required(feature, field)
        if not feature["tickets"]:
            raise ValueError(f"空 feature {feature['id']}")
    tickets = keyed((t for f in features.values() for t in f["tickets"]), r"CAN-[0-9]{3,}")
    graph = {}
    for key, ticket in tickets.items():
        for field in FIELDS:
            required(ticket, field)
        if ticket["milestone"] not in ("pilot", "expansion"):
            raise ValueError(f"{key} 里程碑无效")
        deps = ticket["depends"]
        if not isinstance(deps, list) or set(deps) - tickets.keys() or len(set(deps)) != len(deps):
            raise ValueError(f"{key} 依赖无效")
        graph[key] = deps
    tuple(TopologicalSorter(graph).static_order())
    logs = {key: [] for key in tickets}
    for path in HISTORY.glob("*.json"):
        if path.stem not in tickets:
            raise ValueError(f"无对应工单的实施记录 {path.name}")
        logs[path.stem] = json.loads(path.read_text())
    states = {key: state_after(entries) for key, entries in logs.items()}
    for key, state in states.items():
        if state != "backlog" and any(states[dep] != "done" for dep in graph[key]):
            raise ValueError(f"{key} 已启动但有未完成依赖")
    return features, tickets, logs, states


@contextmanager
def board_lock(write):
    descriptor = os.open(HISTORY, os.O_RDONLY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        yield
    finally:
        os.close(descriptor)


def save(key, events):
    data = json.dumps(events, ensure_ascii=False, indent=2) + "\n"
    with tempfile.NamedTemporaryFile(dir=HISTORY, mode="w", delete=False) as tmp:
        name = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(name, HISTORY / f"{key}.json")
        finally:
            name.unlink(missing_ok=True)


def status(ticket, states):
    value = states[ticket["id"]]
    if value == "backlog":
        return "ready" if all(states[d] == "done" for d in ticket["depends"]) else "waiting"
    return value


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for cmd in ("list", "next", "check"):
        sub.add_parser(cmd)
    for cmd in ("show", *TRANSITIONS):
        command = sub.add_parser(cmd)
        command.add_argument("id")
        if cmd in TRANSITIONS:
            command.add_argument("message", help="记录已知情况和下一步，或完成结果")
        if cmd == "start":
            command.add_argument("--owner", required=True, help="负责人或对话标识")
        if cmd in ("note", "resume"):
            command.add_argument("--owner", help="交接后的负责人")
        if cmd == "done":
            for field in ("unit", "live", "perf"):
                command.add_argument(f"--{field}", required=True, help="实际结果及可复查的证据")
    return parser.parse_args()


def run(args):
    features, tickets, logs, states = load()
    action = args.action
    if action == "check":
        print(f"OK · {len(features)} features · {len(tickets)} tickets · 依赖与实施记录有效")
        return
    if action == "list":
        for key, feature in features.items():
            items = feature["tickets"]
            count = sum(states[t['id']] == "done" for t in items)
            print(f"{key} {feature['title']} ({count}/{len(items)})")
            for t in items:
                print(f"  {t['id']} {status(t, states):8} {t['milestone']:9} {t['title']}")
        return
    if action == "next":
        for label in ("active", "blocked", "ready"):
            for key in sorted(tickets, key=lambda k: (tickets[k]["milestone"] != "pilot", k)):
                t = tickets[key]
                if status(t, states) == label:
                    print(f"{label:8} {key} [{t['milestone']}] {t['title']}")
                    if logs[key]:
                        owner = next(e["owner"] for e in reversed(logs[key]) if "owner" in e)
                        print(f"         {owner} · {logs[key][-1]['message']}")
        return
    if args.id not in tickets:
        raise ValueError(f"未知工单 {args.id}")
    t = tickets[args.id]
    events = logs[args.id]
    if action == "show":
        print(f"{args.id} · {status(t, states)} · {t['milestone']} · {t['title']}")
        print("依赖", ", ".join(t["depends"]) or "无")
        for field in FIELDS[1:]:
            print(f"{field}  {t[field]}")
        for entry in events:
            print(json.dumps(entry, ensure_ascii=False))
        return
    if action == "start" and status(t, states) == "waiting":
        raise ValueError("依赖尚未完成：" + ", ".join(d for d in t["depends"] if states[d] != "done"))
    event = {k: v for k, v in vars(args).items() if k != "id" and v is not None}
    event["at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    updated = [*events, event]
    state = state_after(updated)
    save(args.id, updated)
    print(f"{args.id} · {state} · {args.message}")


if __name__ == "__main__":
    arguments = parse_args()
    try:
        with board_lock(arguments.action in TRANSITIONS):
            run(arguments)
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"看板错误：{error}")
