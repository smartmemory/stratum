# stratum

This unreleased 2.0.0 wrapper targets the retired Python tools. The supported Stratum 2.0.0 engine is [the Node.js package](../README.md). The frozen Python dependencies keep their original versions.

Historical installation commands follow.

```bash
pip install stratum
stratum install   # register MCP server with Claude Code
```

Components:
- [`stratum-py`](https://pypi.org/project/stratum-py/) — Python library (`@pipeline`, `@phase`, `stratum.run()`)
- [`stratum-mcp`](https://pypi.org/project/stratum-mcp/) — MCP server for Claude Code
