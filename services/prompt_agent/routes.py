"""Thin asynchronous ComfyUI chat/config API; never exposes provider secrets."""
from __future__ import annotations

from aiohttp import web

from .errors import AgentError, SessionConflict
from .runtime import get_runtime
from .storage import public_state

PREFIX = "/anima/prompt-agent"


def register_routes(routes, runtime_getter=get_runtime) -> None:
    async def body(request):
        # Check origin for browser mutations; API requests without Origin remain usable locally.
        origin = request.headers.get("Origin")
        if origin:
            from urllib.parse import urlsplit
            if urlsplit(origin).netloc != request.host:
                raise web.HTTPForbidden(text="Cross-origin settings writes are not allowed")
        if request.content_length and request.content_length > 300000:
            raise AgentError("请求过大")
        try:
            data = await request.json()
        except (ValueError, UnicodeError) as error:
            raise AgentError("请求必须是 JSON") from error
        if not isinstance(data, dict):
            raise AgentError("请求必须是 JSON 对象")
        return data

    def endpoint(handler):
        async def wrapped(request):
            try:
                return web.json_response(await handler(request), dumps=lambda obj: __import__("json").dumps(obj, ensure_ascii=False))
            except AgentError as error:
                return web.json_response({"error": str(error)}, status=409 if isinstance(error, SessionConflict) else 400)
            except web.HTTPException:
                raise
            except Exception:
                return web.json_response({"error": "Prompt Agent 内部错误，本轮未确认；请检查服务端日志或运行核心测试"}, status=500)
        return wrapped

    async def meta(request):
        return runtime_getter().meta()

    async def config(request):
        return runtime_getter().save_config(await body(request))

    async def activate_provider(request):
        data = await body(request)
        return runtime_getter().activate_provider(data.get("id", ""))

    async def connections(request):
        manager = runtime_getter().connections
        return manager.list() if request.method == "GET" else manager.save(await body(request))

    async def delete_connection(request):
        await body(request)
        return runtime_getter().connections.delete(request.match_info["connection_id"])

    async def test_connection(request):
        return await runtime_getter().connections.test(await body(request))

    async def dsh_connection(request):
        manager = runtime_getter().connections
        return manager.dsh_status() if request.method == "GET" else manager.save_dsh(await body(request))

    async def test_dsh(request):
        return await runtime_getter().connections.test_dsh(await body(request))

    async def native_meta(request):
        source = request.query.get("source")
        return await runtime_getter().native_meta(source) if source else await runtime_getter().native_meta()

    async def native_config(request):
        runtime = runtime_getter()
        runtime.save_native_settings(await body(request))
        return await runtime.native_meta()

    async def native_status(request):
        return runtime_getter().native.status(request.match_info["session_id"],
                                             request.query.get("operation_id", ""))

    async def native_cancel(request):
        data = await body(request)
        return await runtime_getter().native.cancel(request.match_info["session_id"], data.get("operation_id", ""))

    async def presets(request):
        return runtime_getter().presets.save(await body(request))

    async def delete_preset(request):
        if request.can_read_body:
            await body(request)
        elif request.headers.get("Origin"):
            from urllib.parse import urlsplit
            if urlsplit(request.headers["Origin"]).netloc != request.host:
                raise web.HTTPForbidden()
        runtime_getter().presets.delete(request.match_info["preset_id"])
        return {"ok": True}

    async def edit(request):
        return await runtime_getter().execution.execute("edit", await body(request))

    async def expansion_presets(request):
        store = runtime_getter().expansion_presets
        if request.method == "GET":
            return {"presets": store.all()}
        data = await body(request)
        if not isinstance(data.get("instructions"), str) or not data["instructions"].strip():
            raise AgentError("请填写扩写要求")
        return store.save({**data, "mode": "replace"})

    async def delete_expansion_preset(request):
        # Same browser-origin protection as other settings mutations, including DELETE.
        origin = request.headers.get("Origin")
        if origin:
            from urllib.parse import urlsplit
            if urlsplit(origin).netloc != request.host:
                raise web.HTTPForbidden()
        runtime_getter().expansion_presets.delete(request.match_info["preset_id"])
        return {"ok": True}

    async def interrogate(request):
        return await runtime_getter().execution.execute("interrogate", await body(request))

    async def accept_interrogation(request):
        return runtime_getter().agent.accept_interrogation(await body(request))

    async def expand_interrogation(request):
        return await runtime_getter().execution.execute("expand-interrogation", await body(request))

    async def character_candidates(request):
        from .image_options import character_queries
        options = await body(request)
        queries, _ = character_queries(options)
        if not queries:
            raise AgentError("请填写角色名，或在扩写要求中明确写出换成／加入的角色。")
        return await runtime_getter().references.lookup({"tags": [], "characters": queries})

    async def vision_models(request):
        data = await body(request)
        return await runtime_getter().connections.model_catalog(data.get("source", "current"))

    async def interrogation_config(request):
        return runtime_getter().interrogation.config.save(await body(request))

    async def session(request):
        return {"state": public_state(runtime_getter().sessions.load(request.match_info["session_id"]))}

    async def control(request):
        data = await body(request)
        sid, action = request.match_info["session_id"], request.match_info["action"]
        if action == "retry":
            return await runtime_getter().execution.execute("retry", {"session_id": sid, "revision": data.get("revision"),
                **({"native_operation_id": data["native_operation_id"]} if "native_operation_id" in data else {}),
                **({"model_selection": data["model_selection"]} if "model_selection" in data else {})})
        return runtime_getter().agent.control(sid, data.get("revision"), action)

    async def submit_task(request):
        data = await body(request)
        if not isinstance(data.get("request"), dict):
            raise AgentError("任务 request 必须是对象")
        return runtime_getter().execution.start(data.get("kind"), data["request"])

    async def task_status(request):
        return runtime_getter().execution.status(request.match_info["task_id"], request.query.get("session_id", ""))

    async def cancel_task(request):
        data = await body(request)
        return runtime_getter().execution.cancel(request.match_info["task_id"], data.get("session_id", ""))

    async def catalog_status(request):
        from ..character_catalog import current
        return current().status()

    async def catalog_config(request):
        from ..character_catalog import current
        data = await body(request)
        try:
            return current().configure(data)
        except ValueError as error:
            raise AgentError(str(error)) from error

    async def catalog_refresh(request):
        await body(request)
        from ..character_catalog import current
        return current().request_refresh(force=True)

    routes.get(PREFIX + "/catalog")(endpoint(catalog_status))
    routes.post(PREFIX + "/catalog")(endpoint(catalog_config))
    routes.post(PREFIX + "/catalog/refresh")(endpoint(catalog_refresh))
    routes.post(PREFIX + "/tasks")(endpoint(submit_task))
    routes.get(PREFIX + "/tasks/{task_id}")(endpoint(task_status))
    routes.post(PREFIX + "/tasks/{task_id}/cancel")(endpoint(cancel_task))
    routes.get(PREFIX + "/meta")(endpoint(meta))
    routes.post(PREFIX + "/config")(endpoint(config))
    routes.post(PREFIX + "/activate-provider")(endpoint(activate_provider))
    routes.get(PREFIX + "/connections")(endpoint(connections))
    routes.post(PREFIX + "/connections")(endpoint(connections))
    routes.delete(PREFIX + "/connections/{connection_id}")(endpoint(delete_connection))
    routes.post(PREFIX + "/connections/test")(endpoint(test_connection))
    routes.get(PREFIX + "/dsh-connection")(endpoint(dsh_connection))
    routes.post(PREFIX + "/dsh-connection")(endpoint(dsh_connection))
    routes.post(PREFIX + "/dsh-connection/test")(endpoint(test_dsh))
    routes.get(PREFIX + "/native/meta")(endpoint(native_meta))
    routes.post(PREFIX + "/native/config")(endpoint(native_config))
    routes.get(PREFIX + "/native/session/{session_id}")(endpoint(native_status))
    routes.post(PREFIX + "/native/session/{session_id}/cancel")(endpoint(native_cancel))
    routes.post(PREFIX + "/presets")(endpoint(presets))
    routes.delete(PREFIX + "/presets/{preset_id}")(endpoint(delete_preset))
    routes.get(PREFIX + "/expansion-presets")(endpoint(expansion_presets))
    routes.post(PREFIX + "/expansion-presets")(endpoint(expansion_presets))
    routes.delete(PREFIX + "/expansion-presets/{preset_id}")(endpoint(delete_expansion_preset))
    routes.post(PREFIX + "/edit")(endpoint(edit))
    routes.post(PREFIX + "/interrogate")(endpoint(interrogate))
    routes.post(PREFIX + "/accept-interrogation")(endpoint(accept_interrogation))
    routes.post(PREFIX + "/expand-interrogation")(endpoint(expand_interrogation))
    routes.post(PREFIX + "/character-candidates")(endpoint(character_candidates))
    routes.post(PREFIX + "/vision-models")(endpoint(vision_models))
    routes.post(PREFIX + "/interrogation-config")(endpoint(interrogation_config))
    routes.get(PREFIX + "/session/{session_id}")(endpoint(session))
    routes.post(PREFIX + "/session/{session_id}/{action}")(endpoint(control))
