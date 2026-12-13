"""Build only. Supply the verified dedicated Tunnel ID through stdin, never a profile."""
import argparse
import io
import json
import re
import sys
import zipfile
from pathlib import Path


def build(tunnel_id):
    if not re.fullmatch(r"tunnel_[a-z0-9]{32}", tunnel_id):
        raise ValueError("Expected one dedicated Tunnel ID")
    schema = "https://agent-plugins.org/schemas/1.0.0/"
    manifests = {
        "plugin.json": {
            "$schema": schema + "plugin.schema.json",
            "name": "agent-continue-windows",
            "version": "0.1.0",
            "description": "Read and deliver files in the selected AgentContinue Windows workspace.",
            "extensions": {"com.openai": {"interface": {
                "displayName": "AgentContinue Windows Acceptance",
                "shortDescription": "Windows workspace files",
            }}},
        },
        "mcp.json": {
            "$schema": schema + "mcp.schema.json",
            "mcpServers": {"agent-continue-windows": {
                "type": "streamable-http",
                "extensions": {"com.openai": {"tunnelId": tunnel_id}},
            }},
        },
    }
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        for name, value in manifests.items():
            archive.writestr(zipfile.ZipInfo(name), json.dumps(value).encode())
    return data.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.output.suffix.lower() != ".zip":
        parser.error("Expected a new private ZIP path")
    try:
        value = sys.stdin.read(128)
        if len(value) == 128:
            parser.error("Unexpected input length")
        payload = build(value.rstrip("\r\n"))
    except ValueError:
        parser.error("Expected one dedicated Tunnel ID")
    with args.output.open("xb") as output:
        output.write(payload)
