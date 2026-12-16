"""The runner's static manifest must equal what the service really serves.

The stdio runner answers ``initialize``, ``tools/list`` and
``resources/templates/list`` from runtime/wiki-manager-manifest.js while the
container warms up, so any drift shows clients a different surface.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import unittest
from pathlib import Path

from fastmcp import Client

from test_app import load_app_module, settings

REPO = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")


def load_js(module: str) -> dict:
    path = (REPO / "runtime" / module).as_posix()
    output = subprocess.run(
        [NODE, "-p", f"JSON.stringify(require({json.dumps(path)}))"],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(output)


@unittest.skipUnless(NODE, "node is required to read the runner manifest")
class ManifestParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        app_module = load_app_module()
        original = app_module.Settings.__dict__["load"]
        app_module.Settings.load = staticmethod(settings)
        try:
            app = app_module.create_app()
        finally:
            app_module.Settings.load = original

        async def served():
            async with Client(app.state.mcp) as client:
                return (
                    client.instructions,
                    await client.list_tools(),
                    await client.list_resource_templates(),
                )

        cls.app_module = app_module
        cls.instructions, cls.tools, cls.templates = asyncio.run(served())
        cls.manifest = load_js("wiki-manager-manifest.js")
        cls.contract = load_js("wiki-manager-contract.js")

    def test_tools_match(self) -> None:
        keys = ("name", "description", "inputSchema", "annotations")
        served = [
            {key: value for key, value in tool.model_dump(mode="json", by_alias=True, exclude_none=True).items() if key in keys}
            for tool in self.tools
        ]
        self.assertEqual(self.manifest["TOOLS"], served)

    def test_resource_templates_match(self) -> None:
        keys = ("uriTemplate", "name", "description", "mimeType")
        served = [
            {key: value for key, value in template.model_dump(mode="json", by_alias=True, exclude_none=True).items() if key in keys}
            for template in self.templates
        ]
        self.assertEqual(self.manifest["RESOURCE_TEMPLATES"], served)

    def test_instructions_match_and_fit_the_client_limit(self) -> None:
        self.assertEqual(self.manifest["INSTRUCTIONS"], self.instructions)
        self.assertLessEqual(len(self.manifest["INSTRUCTIONS"]), 512)

    def test_contract_lists_the_served_tools_and_version(self) -> None:
        compatibility = self.contract["COMPATIBILITY"]
        self.assertEqual(sorted(compatibility["requiredTools"]), sorted(tool.name for tool in self.tools))
        self.assertEqual(
            compatibility["maximumMcpToolContractVersion"],
            self.app_module.MCP_TOOL_CONTRACT_VERSION,
        )


if __name__ == "__main__":
    unittest.main()
