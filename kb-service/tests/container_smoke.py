"""Read-only HTTP/MCP smoke probe for a running release-candidate container."""

from __future__ import annotations

import http.client
import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / "runtime"


def load_js(module: str, export: str):
    """Read an export of the runner's shared contract or static manifest."""
    script = f"console.log(JSON.stringify(require(process.argv[1]).{export}));"
    output = subprocess.check_output(["node", "-e", script, str(RUNTIME / module)], text=True)
    return json.loads(output)


def release_contract() -> dict:
    return load_js("wiki-manager-contract.js", "COMPATIBILITY")


def decode_response(response: http.client.HTTPResponse) -> dict:
    body = response.read().decode("utf-8")
    if response.status >= 400:
        raise RuntimeError(f"HTTP {response.status}: {body}")
    if not body.strip():
        return {}
    if "text/event-stream" in (response.getheader("content-type") or ""):
        payloads = [line[5:].strip() for line in body.splitlines() if line.startswith("data:")]
        if not payloads:
            raise RuntimeError(f"SSE response contained no data: {body}")
        return json.loads(payloads[-1])
    return json.loads(body)


def post(port: int, message: dict, session_id: str | None = None) -> tuple[dict, str | None]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
    }
    if session_id:
        headers["mcp-session-id"] = session_id
    connection.request("POST", "/mcp/", json.dumps(message), headers)
    response = connection.getresponse()
    next_session = response.getheader("mcp-session-id") or session_id
    decoded = decode_response(response)
    connection.close()
    return decoded, next_session


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 18111
    expected_contract = release_contract()
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    connection.request("GET", "/version")
    version = decode_response(connection.getresponse())
    connection.close()
    assert version["service_version"] == expected_contract["currentServiceVersion"], version
    assert version["index_schema_version"] == expected_contract["indexSchemaVersion"], version
    assert (
        expected_contract["minimumMcpToolContractVersion"]
        <= version["mcp_tool_contract_version"]
        <= expected_contract["maximumMcpToolContractVersion"]
    ), version

    initialized, session = post(
        port,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "release-smoke", "version": "1.0.0"},
            },
        },
    )
    assert initialized.get("result", {}).get("serverInfo"), initialized
    # The runner answers initialize from its manifest while the container warms up.
    instructions = initialized["result"].get("instructions", "")
    assert instructions == load_js("wiki-manager-manifest.js", "INSTRUCTIONS"), initialized
    assert len(instructions) <= 512, initialized
    post(port, {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}, session)

    tools, session = post(port, {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}, session)
    names = {tool["name"] for tool in tools["result"]["tools"]}
    expected_tools = set(expected_contract["requiredTools"])
    assert expected_tools <= names, names

    searched, _ = post(
        port,
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "wiki_search",
                "arguments": {"query": "repository map owner major implementation areas", "top_k": 1},
            },
        },
        session,
    )
    assert not searched.get("error") and not searched.get("result", {}).get("isError"), searched

    listed, _ = post(port, {"jsonrpc": "2.0", "id": 4, "method": "resources/list", "params": {}}, session)
    uris = [resource["uri"] for resource in listed["result"]["resources"]]
    notes = [uri for uri in uris if uri.startswith("wiki://notes/")]
    assert "wiki://tree" in uris and "wiki://schema" in uris and "wiki://graph" in uris and "wiki://verification" in uris and notes, uris
    read, _ = post(port, {"jsonrpc": "2.0", "id": 5, "method": "resources/read", "params": {"uri": notes[0]}}, session)
    assert read["result"]["contents"][0]["text"], read
    graph, _ = post(port, {"jsonrpc": "2.0", "id": 6, "method": "resources/read", "params": {"uri": "wiki://graph"}}, session)
    graph_body = json.loads(graph["result"]["contents"][0]["text"])
    assert {"nodes", "edges", "dangling", "counts"} <= set(graph_body), graph_body
    print(
        f"container-smoke: health, version, initialize, instructions, {len(expected_tools)} tools, "
        f"search, {len(notes)} note resources, graph ok"
    )


if __name__ == "__main__":
    main()
