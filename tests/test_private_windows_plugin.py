import io
import json
import unittest
import zipfile
from pathlib import Path
from runpy import run_path

build = run_path(str(Path(__file__).resolve().parents[1] / "scripts/private_windows_plugin.py"))["build"]


class PrivatePlugin(unittest.TestCase):
    def test_only_portable_manifests(self):
        identity = "tunnel_" + "a1" * 16
        with zipfile.ZipFile(io.BytesIO(build(identity))) as archive:
            self.assertEqual(archive.namelist(), ["plugin.json", "mcp.json"])
            plugin = json.loads(archive.read("plugin.json"))
            self.assertLessEqual(len(plugin["extensions"]["com.openai"]["interface"]["shortDescription"]), 30)
            self.assertEqual(plugin["extensions"]["com.openai"]["interface"]["displayName"],
                             "AgentContinue Windows Acceptance")
            servers = json.loads(archive.read("mcp.json"))["mcpServers"]
            self.assertEqual(servers, {"agent-continue-windows": {
                "type": "streamable-http", "extensions": {"com.openai": {"tunnelId": identity}}
            }})

    def test_reject_non_ids(self):
        for value in ("", "https://example.org", "tunnel_" + "A"*32, "tunnel_" + "a"*31,
                      "tunnel_" + "a"*33, "tunnel_" + "a"*32 + "\nother"):
            with self.assertRaises(ValueError):
                build(value)


if __name__ == "__main__":
    unittest.main()
