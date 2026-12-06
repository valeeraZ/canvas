"""Exercise the real CLI against an isolated copy of the project board."""

import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


class BoardTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.cli = root / "tools/canvas_board.py"
        self.cli.parent.mkdir()
        shutil.copy(ROOT / "tools/canvas_board.py", self.cli)
        self.board = root / "docs/canvas-v2"
        (self.board / "implementation").mkdir(parents=True)
        self.file = self.board / "backlog.json"
        shutil.copy(ROOT / "docs/canvas-v2/backlog.json", self.file)

    def call(self, *args):
        return subprocess.run([sys.executable, str(self.cli), *args], capture_output=True, text=True)

    def ok(self, *args):
        result = self.call(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_handoff_and_dependencies(self):
        self.assertNotEqual(self.call("start", "CAN-004", "等待", "--owner", "A").returncode, 0)
        self.ok("start", "CAN-003", "分支 work", "--owner", "A")
        self.ok("block", "CAN-003", "等待样例")
        self.assertIn("等待样例", self.ok("next"))
        self.ok("resume", "CAN-003", "得到样例", "--owner", "B")
        self.assertIn("B · 得到样例", self.ok("next"))
        self.ok("note", "CAN-003", "已验证账户流程")
        self.assertNotEqual(self.call("done", "CAN-003", "缺证据").returncode, 0)
        self.ok("done", "CAN-003", "提交 abc", "--unit", "单元结果", "--live", "浏览器记录", "--perf", "延迟基线")
        self.assertIn("ready    CAN-004", self.ok("next"))
        self.assertIn("浏览器记录", self.ok("show", "CAN-003"))
        self.assertNotEqual(self.call("resume", "CAN-003", "重复启动").returncode, 0)
        self.ok("check")

    def test_concurrent_claim(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda who: self.call("start", "CAN-002", "领取", "--owner", who), ["A", "B"]))
        self.assertEqual(sorted(r.returncode for r in results), [0, 1])
        self.ok("check")

    def test_check_refuses_invalid_dependencies(self):
        catalog = json.loads(self.file.read_text())
        ticket = catalog[0]["tickets"][0]
        for bad in (["CAN-999"], [ticket["id"]]):
            ticket["depends"] = bad
            self.file.write_text(json.dumps(catalog))
            self.assertNotEqual(self.call("check").returncode, 0)


if __name__ == "__main__":
    unittest.main()
