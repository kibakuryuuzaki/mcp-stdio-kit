"""n8n_mcp.py: a zero-dependency stdio MCP server for the n8n public API.

Tools: list_workflows, get_workflow_details, activate_workflow,
list_executions, get_execution_details. Standard library only.
"""
import json
import os
import ssl
import sys
import urllib.parse
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")
sys.stdin.reconfigure(encoding="utf-8")


def load_n8n_config():
    """Read N8N_URL and N8N_API_KEY from the environment.

    Use env_launcher.mjs (or the "env" block of mcp_config.json) to supply them.
    """
    url = os.environ.get("N8N_URL", "").rstrip("/")
    key = os.environ.get("N8N_API_KEY", "")
    if not url or not key:
        raise RuntimeError("Set N8N_URL and N8N_API_KEY in the environment")
    return url, key


def n8n_request(method: str, path: str, body=None):
    base_url, api_key = load_n8n_config()
    url = f"{base_url}/api/v1{path}"
    headers = {"X-N8N-API-KEY": api_key, "Accept": "application/json"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    ctx = ssl.create_default_context()
    if os.environ.get("N8N_INSECURE_TLS") == "1":
        # Only for self-signed certificates on a host you control.
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, context=ctx, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


TOOLS = [
    {
        "name": "list_workflows",
        "description": "Lists n8n workflows (id, name, active, updatedAt).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "active": {"type": "boolean", "description": "Filter by active status"},
                "limit": {"type": "number", "default": 100},
            },
        },
    },
    {
        "name": "get_workflow_details",
        "description": "Gets full JSON details of an n8n workflow by workflowId.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workflowId": {"type": "string", "description": "The workflow ID"}
            },
            "required": ["workflowId"],
        },
    },
    {
        "name": "activate_workflow",
        "description": "Activates or deactivates an n8n workflow.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workflowId": {"type": "string"},
                "active": {"type": "boolean", "default": True},
            },
            "required": ["workflowId", "active"],
        },
    },
    {
        "name": "list_executions",
        "description": "Lists recent n8n workflow executions.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workflowId": {"type": "string"},
                "status": {"type": "string", "description": "error, success, waiting"},
                "limit": {"type": "number", "default": 20},
            },
        },
    },
    {
        "name": "get_execution_details",
        "description": "Gets details of a specific n8n execution by executionId.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "executionId": {"type": "string"},
                "includeData": {"type": "boolean", "default": True},
            },
            "required": ["executionId"],
        },
    },
]


def handle_tool(name: str, args: dict):
    if name == "list_workflows":
        qs = {"limit": int(args.get("limit", 100))}
        if "active" in args and args["active"] is not None:
            qs["active"] = "true" if args["active"] else "false"
        res = n8n_request("GET", "/workflows?" + urllib.parse.urlencode(qs))
        items = [
            {
                "id": w.get("id"),
                "name": w.get("name"),
                "active": w.get("active"),
                "updatedAt": w.get("updatedAt"),
                "errorWorkflow": (w.get("settings") or {}).get("errorWorkflow"),
            }
            for w in res.get("data", [])
        ]
        return json.dumps(items, ensure_ascii=False)

    if name == "get_workflow_details":
        wf_id = args["workflowId"]
        return json.dumps(n8n_request("GET", f"/workflows/{wf_id}"), ensure_ascii=False)

    if name == "activate_workflow":
        wf_id = args["workflowId"]
        action = "activate" if args.get("active", True) else "deactivate"
        return json.dumps(n8n_request("POST", f"/workflows/{wf_id}/{action}"), ensure_ascii=False)

    if name == "list_executions":
        qs = {"limit": int(args.get("limit", 20))}
        if args.get("workflowId"):
            qs["workflowId"] = args["workflowId"]
        if args.get("status"):
            qs["status"] = args["status"]
        return json.dumps(n8n_request("GET", "/executions?" + urllib.parse.urlencode(qs)), ensure_ascii=False)

    if name == "get_execution_details":
        ex_id = args["executionId"]
        inc = "true" if args.get("includeData", True) else "false"
        return json.dumps(n8n_request("GET", f"/executions/{ex_id}?includeData={inc}"), ensure_ascii=False)

    raise ValueError(f"Unknown tool: {name}")


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue

        method = msg.get("method")
        msg_id = msg.get("id")

        if method == "initialize":
            resp = {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "n8n-local-mcp", "version": "1.0.0"},
                },
            }
            print(json.dumps(resp), flush=True)
        elif method == "tools/list":
            resp = {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
            print(json.dumps(resp), flush=True)
        elif method == "tools/call":
            params = msg.get("params") or {}
            t_name = params.get("name")
            t_args = params.get("arguments") or {}
            try:
                out = handle_tool(t_name, t_args)
                resp = {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {"content": [{"type": "text", "text": out}]},
                }
            except Exception as e:
                resp = {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {
                        "isError": True,
                        "content": [{"type": "text", "text": f"Error: {type(e).__name__}: {e}"}],
                    },
                }
            print(json.dumps(resp, ensure_ascii=False), flush=True)
        elif msg_id is not None:
            print(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": {}}), flush=True)


if __name__ == "__main__":
    main()
