import io
import os
import pickle
import threading
import tomllib
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

from flask import Flask, abort, jsonify, render_template, request, send_file, send_from_directory, session, url_for
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix

from rag import answer, build_answer_sources, build_index, chunk_text, extract_text, generate_chart, get_image_mime_type, is_image_file, retrieve, web_search_answer


app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_port=1)
app.config["MAX_CONTENT_LENGTH"] = 32 * 1024 * 1024
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)
app.secret_key = os.environ.get("FLASK_SECRET_KEY", "smart-knowledge-navigator-dev")
BASE_DIR = os.path.dirname(__file__)
DATA_DIR = os.path.join(BASE_DIR, "data", "sessions")

SESSION_LOCK = threading.Lock()
ALLOWED_EXTENSIONS = {
    ".pdf",
    ".html",
    ".htm",
    ".zip",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".bmp",
}


def _is_api_request() -> bool:
    return request.path in {"/upload", "/status", "/ask", "/chats"} or request.path.startswith("/chats/")


def _is_allowed_origin(origin: str | None) -> bool:
    if not origin:
        return False

    parsed = urlparse(origin)
    if parsed.scheme not in {"http", "https"}:
        return False

    allowed_origins = {
        "127.0.0.1",
        "localhost",
    }
    configured_origins = os.environ.get("ALLOWED_ORIGINS", "")
    for configured_origin in configured_origins.split(","):
        value = configured_origin.strip()
        if not value:
            continue

        if "://" in value:
            configured_hostname = urlparse(value).hostname
            if configured_hostname:
                allowed_origins.add(configured_hostname)
            continue

        allowed_origins.add(value)

    hostname = (parsed.hostname or "").strip().lower()
    return hostname in {entry.lower() for entry in allowed_origins}


def _get_run_settings() -> dict:
    host = os.environ.get("FLASK_HOST", "0.0.0.0").strip() or "0.0.0.0"
    port = int(os.environ.get("FLASK_PORT", "5000"))
    debug = os.environ.get("FLASK_DEBUG", "").strip().lower() in {"1", "true", "yes", "on"}
    return {"host": host, "port": port, "debug": debug}


def _load_api_key() -> None:
    secrets_path = os.path.join(os.path.dirname(__file__), ".streamlit", "secrets.toml")
    if not os.path.exists(secrets_path):
        return

    with open(secrets_path, "rb") as secrets_file:
        secret_key = tomllib.load(secrets_file).get("GEMINI_API_KEY")

    if secret_key:
        os.environ["GEMINI_API_KEY"] = secret_key


_load_api_key()


def _get_session_id() -> str:
    session.permanent = True
    session_id = session.get("session_id")
    if not session_id:
        session_id = str(uuid.uuid4())
        session["session_id"] = session_id
    return session_id
def _get_extension(filename: str) -> str:
    return os.path.splitext(filename.lower())[1]


def _summarize_file_names(file_names: list[str]) -> str:
    if not file_names:
        return "files"
    if len(file_names) == 1:
        return file_names[0]
    return f"{len(file_names)} files"


def _question_requests_visual_return(question: str) -> bool:
    lowered = question.lower()
    request_terms = (
        "show",
        "display",
        "return",
        "send",
        "provide",
        "attach",
        "give me",
        "open",
    )
    visual_terms = (
        "image",
        "images",
        "chart",
        "charts",
        "graph",
        "graphs",
        "plot",
        "plots",
        "diagram",
        "diagrams",
        "figure",
        "figures",
        "visual",
        "visuals",
        "pie chart",
        "bar chart",
        "line chart",
        "line graph",
        "scatter plot",
        "histogram",
        "map",
        "plan",
    )
    return any(term in lowered for term in request_terms) and any(term in lowered for term in visual_terms)


def _question_requests_chart_generation(question: str) -> bool:
    lowered = question.lower()
    request_terms = (
        "show",
        "display",
        "return",
        "send",
        "provide",
        "create",
        "generate",
        "make",
        "draw",
        "plot",
        "visualize",
        "visualise",
    )
    chart_terms = (
        "chart",
        "charts",
        "graph",
        "graphs",
        "plot",
        "plots",
        "visualize",
        "visualise",
        "bar chart",
        "line chart",
        "line graph",
        "pie chart",
        "scatter plot",
        "histogram",
    )
    phrase_terms = (
        "as a chart",
        "as chart",
        "as a graph",
        "as graph",
        "as a plot",
        "as plot",
        "as a bar chart",
        "as a line chart",
        "as a line graph",
        "as a pie chart",
        "into a chart",
        "into a graph",
        "into a plot",
        "into a bar chart",
        "into a line chart",
        "into a line graph",
        "into a pie chart",
    )
    return any(term in lowered for term in chart_terms) and (
        any(term in lowered for term in request_terms)
        or any(term in lowered for term in phrase_terms)
        or lowered.startswith(chart_terms)
    )


def _build_file_buffer(file_name: str, file_bytes: bytes):
    buffer = io.BytesIO(file_bytes)
    buffer.name = file_name
    buffer.seek(0)
    return buffer


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _clean_preview(text: str, limit: int = 64) -> str:
    compact = " ".join((text or "").split())
    if len(compact) <= limit:
        return compact
    return f"{compact[: limit - 1].rstrip()}..."


def _default_knowledge_base_state() -> dict:
    return {
        "job_id": None,
        "status": "idle",
        "message": "Waiting for upload.",
        "error": None,
        "file_name": None,
        "file_names": [],
        "file_count": 0,
        "index": None,
        "model": None,
        "chunks": None,
        "chunk_count": 0,
        "image_assets": [],
    }


def _build_empty_chat() -> dict:
    timestamp = _utc_now()
    return {
        "chat_id": uuid.uuid4().hex,
        "title": "New chat",
        "created_at": timestamp,
        "updated_at": timestamp,
        "messages": [],
        "knowledge_base": _default_knowledge_base_state(),
    }


def _session_chat_dir(session_id: str) -> str:
    return os.path.join(DATA_DIR, session_id, "chats")


def _chat_path(session_id: str, chat_id: str) -> str:
    return os.path.join(_session_chat_dir(session_id), f"{chat_id}.pkl")


def _normalize_chat(chat: dict) -> dict:
    normalized = dict(chat or {})
    normalized.setdefault("chat_id", uuid.uuid4().hex)
    normalized.setdefault("title", "New chat")
    normalized.setdefault("created_at", _utc_now())
    normalized.setdefault("updated_at", normalized["created_at"])
    normalized.setdefault("messages", [])

    knowledge_base = dict(normalized.get("knowledge_base") or {})
    for key, value in _default_knowledge_base_state().items():
        knowledge_base.setdefault(key, value)
    normalized["knowledge_base"] = knowledge_base
    return normalized


def _load_chat_unlocked(session_id: str, chat_id: str) -> dict | None:
    path = _chat_path(session_id, chat_id)
    if not os.path.exists(path):
        return None

    with open(path, "rb") as chat_file:
        return _normalize_chat(pickle.load(chat_file))


def _save_chat_unlocked(session_id: str, chat: dict) -> None:
    os.makedirs(_session_chat_dir(session_id), exist_ok=True)
    path = _chat_path(session_id, chat["chat_id"])
    with open(path, "wb") as chat_file:
        pickle.dump(chat, chat_file)


def _get_chat(session_id: str, chat_id: str) -> dict | None:
    with SESSION_LOCK:
        return _load_chat_unlocked(session_id, chat_id)


def _save_chat(session_id: str, chat: dict) -> None:
    with SESSION_LOCK:
        _save_chat_unlocked(session_id, chat)


def _list_chats(session_id: str) -> list[dict]:
    with SESSION_LOCK:
        chat_dir = _session_chat_dir(session_id)
        if not os.path.isdir(chat_dir):
            return []

        chats = []
        for entry in os.listdir(chat_dir):
            if not entry.endswith(".pkl"):
                continue

            chat_id = os.path.splitext(entry)[0]
            chat = _load_chat_unlocked(session_id, chat_id)
            if chat:
                chats.append(chat)

    chats.sort(key=lambda item: item.get("updated_at", ""), reverse=True)
    return chats


def _get_or_create_chat(session_id: str, chat_id: str | None = None) -> dict:
    if chat_id:
        chat = _get_chat(session_id, chat_id)
        if chat:
            return chat

    chats = _list_chats(session_id)
    if chats:
        return chats[0]

    chat = _build_empty_chat()
    _save_chat(session_id, chat)
    return chat


def _derive_chat_title(question: str, fallback: str = "New chat") -> str:
    compact = " ".join((question or "").split())
    if not compact:
        return fallback
    if len(compact) <= 52:
        return compact
    return f"{compact[:51].rstrip()}..."


def _build_conversation_context(messages: list[dict], limit: int = 6) -> str:
    if not messages:
        return ""

    selected_messages = messages[-limit:]
    context_lines = []

    for message in selected_messages:
        role = "User" if message.get("role") == "user" else "Assistant"
        content = _clean_preview(message.get("content", ""), limit=700)
        if content:
            context_lines.append(f"{role}: {content}")

    return "\n".join(context_lines)


def _serialize_source(chat_id: str, source: dict) -> dict:
    serialized = dict(source or {})
    if serialized.get("kind") == "image" and serialized.get("asset_id"):
        serialized["url"] = url_for("uploaded_image", chat_id=chat_id, asset_id=serialized["asset_id"])
    return serialized


def _serialize_returned_image(chat_id: str, image: dict) -> dict:
    serialized = {
        "asset_id": image.get("asset_id"),
        "file_name": image.get("file_name"),
    }
    if image.get("asset_id"):
        serialized["url"] = url_for("uploaded_image", chat_id=chat_id, asset_id=image["asset_id"])
    return serialized


def _serialize_returned_chart(chart: dict) -> dict:
    return {
        "type": chart.get("type"),
        "title": chart.get("title"),
        "x_label": chart.get("x_label"),
        "y_label": chart.get("y_label"),
        "labels": chart.get("labels", []),
        "datasets": chart.get("datasets", []),
        "notes": chart.get("notes"),
    }


def _serialize_message(chat_id: str, message: dict) -> dict:
    serialized = {
        "role": message.get("role"),
        "content": message.get("content", ""),
        "created_at": message.get("created_at"),
    }

    if message.get("role") == "assistant":
        sources = [_serialize_source(chat_id, source) for source in message.get("sources", [])]
        returned_images = [_serialize_returned_image(chat_id, image) for image in message.get("returned_images", [])]
        returned_charts = [_serialize_returned_chart(chart) for chart in message.get("returned_charts", [])]
        serialized.update(
            {
                "mode": message.get("mode"),
                "sources": sources,
                "source_count": len(sources),
                "returned_images": returned_images,
                "returned_image_count": len(returned_images),
                "returned_charts": returned_charts,
                "returned_chart_count": len(returned_charts),
                "file_name": message.get("file_name"),
                "file_names": message.get("file_names", []),
                "file_count": message.get("file_count", 0),
            }
        )

    return serialized


def _serialize_knowledge_base(knowledge_base: dict) -> dict:
    return {
        "status": knowledge_base["status"],
        "message": knowledge_base["message"],
        "file_name": knowledge_base["file_name"],
        "file_names": knowledge_base["file_names"],
        "file_count": knowledge_base["file_count"],
        "chunk_count": knowledge_base["chunk_count"],
        "error": knowledge_base["error"],
    }


def _build_chat_summary(chat: dict) -> dict:
    messages = chat.get("messages", [])
    last_message = messages[-1] if messages else None
    preview = _clean_preview(last_message.get("content", "") if last_message else "", limit=72)

    return {
        "chat_id": chat["chat_id"],
        "title": chat.get("title", "New chat"),
        "created_at": chat.get("created_at"),
        "updated_at": chat.get("updated_at"),
        "message_count": len(messages),
        "last_message_preview": preview or "No messages yet.",
        "knowledge_base": _serialize_knowledge_base(chat["knowledge_base"]),
    }


def _serialize_chat(chat: dict, include_messages: bool = True) -> dict:
    serialized = _build_chat_summary(chat)
    if include_messages:
        serialized["messages"] = [_serialize_message(chat["chat_id"], message) for message in chat.get("messages", [])]
    return serialized


def _append_assistant_turn(chat: dict, question: str, response_payload: dict) -> dict:
    question_time = _utc_now()
    answer_time = _utc_now()

    chat["messages"].append(
        {
            "role": "user",
            "content": question,
            "created_at": question_time,
        }
    )
    chat["messages"].append(
        {
            "role": "assistant",
            "content": response_payload["answer"],
            "created_at": answer_time,
            "mode": response_payload["mode"],
            "sources": response_payload.get("sources", []),
            "returned_images": [
                {
                    "asset_id": image.get("asset_id"),
                    "file_name": image.get("file_name"),
                }
                for image in response_payload.get("returned_images", [])
            ],
            "returned_charts": [
                _serialize_returned_chart(chart)
                for chart in response_payload.get("returned_charts", [])
            ],
            "file_name": response_payload.get("file_name"),
            "file_names": response_payload.get("file_names", []),
            "file_count": response_payload.get("file_count", 0),
        }
    )

    if len(chat["messages"]) <= 2:
        chat["title"] = _derive_chat_title(question, fallback=chat.get("title", "New chat"))

    chat["updated_at"] = answer_time
    return chat


def _store_processing_state(session_id: str, chat_id: str, job_id: str, file_names: list[str]) -> None:
    file_label = _summarize_file_names(file_names)

    with SESSION_LOCK:
        chat = _load_chat_unlocked(session_id, chat_id)
        if not chat:
            return

        chat["knowledge_base"] = {
            "job_id": job_id,
            "status": "processing",
            "message": f"Indexing {file_label} in the background.",
            "error": None,
            "file_name": file_label,
            "file_names": file_names,
            "file_count": len(file_names),
            "index": None,
            "model": None,
            "chunks": None,
            "chunk_count": 0,
            "image_assets": [],
        }
        if not chat.get("messages") and chat.get("title") == "New chat":
            chat["title"] = _derive_chat_title(file_label, fallback="New chat")
        chat["updated_at"] = _utc_now()
        _save_chat_unlocked(session_id, chat)


def _run_indexing_job(
    session_id: str,
    chat_id: str,
    job_id: str,
    uploaded_files: list[tuple[str, bytes]],
) -> None:
    try:
        combined_chunks = []
        image_assets = []

        for file_name, file_bytes in uploaded_files:
            if is_image_file(file_name):
                mime_type = get_image_mime_type(file_name)
                if mime_type:
                    image_assets.append(
                        {
                            "asset_id": uuid.uuid4().hex,
                            "file_name": file_name,
                            "mime_type": mime_type,
                            "bytes": file_bytes,
                        }
                    )

            file_buffer = _build_file_buffer(file_name, file_bytes)
            text = extract_text(file_buffer)
            file_chunks = chunk_text(text)

            for chunk in file_chunks:
                combined_chunks.append(
                    {
                        "id": len(combined_chunks) + 1,
                        "file_name": file_name,
                        "text": chunk["text"],
                    }
                )

        index_obj, model, indexed_chunks = build_index(combined_chunks)
    except Exception as exc:
        with SESSION_LOCK:
            chat = _load_chat_unlocked(session_id, chat_id)
            if not chat:
                return

            knowledge_base = chat["knowledge_base"]
            if knowledge_base.get("job_id") != job_id:
                return

            knowledge_base.update(
                {
                    "status": "error",
                    "message": f"Indexing failed for {knowledge_base['file_name']}.",
                    "error": f"Indexing failed: {exc}",
                    "index": None,
                    "model": None,
                    "chunks": None,
                    "chunk_count": 0,
                    "image_assets": [],
                }
            )
            chat["updated_at"] = _utc_now()
            _save_chat_unlocked(session_id, chat)
        return

    with SESSION_LOCK:
        chat = _load_chat_unlocked(session_id, chat_id)
        if not chat:
            return

        knowledge_base = chat["knowledge_base"]
        if knowledge_base.get("job_id") != job_id:
            return

        knowledge_base.update(
            {
                "status": "ready",
                "message": "Indexing complete.",
                "error": None,
                "index": index_obj,
                "model": model,
                "chunks": indexed_chunks,
                "chunk_count": len(indexed_chunks),
                "image_assets": image_assets,
            }
        )
        chat["updated_at"] = _utc_now()
        _save_chat_unlocked(session_id, chat)


@app.errorhandler(HTTPException)
def handle_http_exception(exc: HTTPException):
    if not _is_api_request():
        return exc
    return jsonify({"error": exc.description or "Request failed."}), exc.code


@app.errorhandler(Exception)
def handle_unexpected_exception(exc: Exception):
    if not _is_api_request():
        raise exc
    return jsonify({"error": f"Server error: {exc}"}), 500


@app.after_request
def add_cors_headers(response):
    origin = request.headers.get("Origin")

    if _is_allowed_origin(origin):
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Credentials"] = "true"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers.add("Vary", "Origin")

    return response


@app.get("/")
def index():
    _get_session_id()
    asset_version = max(
        int(os.path.getmtime(os.path.join(BASE_DIR, "index.css"))),
        int(os.path.getmtime(os.path.join(BASE_DIR, "static", "script.js"))),
    )
    return render_template(
        "index.html",
        asset_version=asset_version,
        api_base_url=(os.environ.get("API_BASE_URL", "").strip().rstrip("/")),
    )


@app.get("/index.css")
def frontend_styles():
    return send_from_directory(BASE_DIR, "index.css")


@app.get("/index.js")
def frontend_script():
    return send_from_directory(os.path.join(BASE_DIR, "static"), "script.js")


@app.get("/chats")
def list_chats():
    session_id = _get_session_id()
    chats = _list_chats(session_id)

    if not chats:
        chat = _build_empty_chat()
        _save_chat(session_id, chat)
        chats = [chat]

    return jsonify(
        {
            "chats": [_build_chat_summary(chat) for chat in chats],
            "default_chat_id": chats[0]["chat_id"],
        }
    )


@app.post("/chats")
def create_chat():
    session_id = _get_session_id()
    chat = _build_empty_chat()
    _save_chat(session_id, chat)
    return jsonify({"chat": _serialize_chat(chat)}), 201


@app.get("/chats/<chat_id>")
def get_chat(chat_id: str):
    session_id = _get_session_id()
    chat = _get_chat(session_id, chat_id)

    if not chat:
        abort(404, description="Chat not found.")

    return jsonify({"chat": _serialize_chat(chat)})


@app.get("/image/<chat_id>/<asset_id>")
def uploaded_image(chat_id: str, asset_id: str):
    session_id = _get_session_id()
    chat = _get_chat(session_id, chat_id)

    if not chat:
        abort(404)

    for image_asset in chat["knowledge_base"].get("image_assets", []):
        if image_asset.get("asset_id") == asset_id:
            return send_file(
                io.BytesIO(image_asset["bytes"]),
                mimetype=image_asset["mime_type"],
                download_name=image_asset["file_name"],
                as_attachment=False,
            )

    abort(404)


@app.post("/upload")
def upload_file():
    session_id = _get_session_id()
    chat_id = (request.form.get("chat_id") or "").strip() or None
    chat = _get_or_create_chat(session_id, chat_id)
    uploaded_files = [
        file
        for file in request.files.getlist("file")
        if file is not None and file.filename
    ]

    if not uploaded_files:
        return jsonify({"error": "Choose at least one file before uploading."}), 400

    prepared_files = []

    for uploaded_file in uploaded_files:
        extension = _get_extension(uploaded_file.filename)
        if extension not in ALLOWED_EXTENSIONS:
            return jsonify({"error": "Unsupported file type. Use PDF, HTML, HTM, ZIP, PNG, JPG, JPEG, WEBP, GIF, or BMP."}), 400

        file_bytes = uploaded_file.read()
        if not file_bytes:
            return jsonify({"error": f"{uploaded_file.filename} is empty."}), 400

        prepared_files.append((uploaded_file.filename, file_bytes))

    file_names = [file_name for file_name, _ in prepared_files]
    file_label = _summarize_file_names(file_names)

    job_id = uuid.uuid4().hex
    _store_processing_state(session_id, chat["chat_id"], job_id, file_names)

    worker = threading.Thread(
        target=_run_indexing_job,
        args=(session_id, chat["chat_id"], job_id, prepared_files),
        daemon=True,
    )
    worker.start()

    return jsonify(
        {
            "chat_id": chat["chat_id"],
            "message": f"Indexing {file_label} in the background.",
            "file_name": file_label,
            "file_names": file_names,
            "file_count": len(file_names),
            "status": "processing",
        }
    ), 202


@app.get("/status")
def index_status():
    session_id = _get_session_id()
    chat_id = (request.args.get("chat_id") or "").strip() or None
    chat = _get_or_create_chat(session_id, chat_id)
    knowledge_base = chat["knowledge_base"]

    return jsonify(
        {
            "chat_id": chat["chat_id"],
            "status": knowledge_base["status"],
            "message": knowledge_base["message"],
            "file_name": knowledge_base["file_name"],
            "file_names": knowledge_base["file_names"],
            "file_count": knowledge_base["file_count"],
            "chunk_count": knowledge_base["chunk_count"],
            "error": knowledge_base["error"],
        }
    )


@app.post("/ask")
def ask_question():
    session_id = _get_session_id()
    payload = request.get_json(silent=True)

    if payload is None:
        return jsonify({"error": "Request body must be valid JSON."}), 400

    if not isinstance(payload, dict):
        return jsonify({"error": "JSON body must be an object with a 'question' field."}), 400

    question = (payload.get("question") or "").strip()
    chat_id = (payload.get("chat_id") or "").strip() or None
    web_search_only = bool(payload.get("web_search_only"))

    if not question:
        return jsonify({"error": "Enter a question before submitting."}), 400

    chat = _get_or_create_chat(session_id, chat_id)
    conversation_context = _build_conversation_context(chat.get("messages", []))
    knowledge_base = chat["knowledge_base"]

    if web_search_only:
        try:
            answer_text, web_sources = web_search_answer(question, conversation_context=conversation_context)
        except Exception as exc:
            return jsonify({"error": f"Question failed: {exc}"}), 500

        response_payload = {
            "chat_id": chat["chat_id"],
            "answer": answer_text,
            "sources": web_sources,
            "source_count": len(web_sources),
            "returned_images": [],
            "returned_image_count": 0,
            "returned_charts": [],
            "returned_chart_count": 0,
            "file_name": None,
            "file_names": [],
            "file_count": 0,
            "mode": "web_search",
        }

        chat = _append_assistant_turn(chat, question, response_payload)
        _save_chat(session_id, chat)
        response_payload["messages"] = [_serialize_message(chat["chat_id"], message) for message in chat["messages"]]
        response_payload["sources"] = [_serialize_source(chat["chat_id"], source) for source in web_sources]
        return jsonify(response_payload)

    if knowledge_base["status"] == "idle":
        return jsonify({"error": "Upload and index one or more files first."}), 400

    if knowledge_base["status"] == "processing":
        return jsonify(
            {
                "error": f"{knowledge_base['file_name']} is still indexing. Ask your question once processing finishes.",
                "status": "processing",
            }
        ), 409

    if knowledge_base["status"] == "error":
        return jsonify(
            {
                "error": knowledge_base["error"] or "Indexing failed. Upload the file again.",
                "status": "error",
            }
        ), 400

    if knowledge_base["status"] != "ready":
        return jsonify({"error": "Upload and index one or more files first."}), 400

    try:
        retrieval_query = question if not conversation_context else f"{conversation_context}\nLatest question: {question}"
        retrieved_chunks = retrieve(
            retrieval_query,
            knowledge_base["index"],
            knowledge_base["model"],
            knowledge_base["chunks"],
        )
        answer_sources = build_answer_sources(retrieved_chunks, knowledge_base.get("image_assets"))
        answer_text = answer(
            question,
            retrieved_chunks,
            knowledge_base.get("image_assets"),
            conversation_context=conversation_context,
        )
        returned_images = []
        returned_charts = []

        if _question_requests_visual_return(question):
            returned_images = [
                {
                    "asset_id": image_asset["asset_id"],
                    "file_name": image_asset["file_name"],
                }
                for image_asset in knowledge_base.get("image_assets", [])
            ]

        if _question_requests_chart_generation(question):
            chart = generate_chart(
                question,
                retrieved_chunks,
                knowledge_base.get("image_assets"),
                conversation_context=conversation_context,
            )
            if chart:
                returned_charts = [chart]
    except Exception as exc:
        return jsonify({"error": f"Question failed: {exc}"}), 500

    response_payload = {
        "chat_id": chat["chat_id"],
        "answer": answer_text,
        "sources": answer_sources,
        "source_count": len(answer_sources),
        "returned_images": [_serialize_returned_image(chat["chat_id"], image) for image in returned_images],
        "returned_image_count": len(returned_images),
        "returned_charts": [_serialize_returned_chart(chart) for chart in returned_charts],
        "returned_chart_count": len(returned_charts),
        "file_name": knowledge_base["file_name"],
        "file_names": knowledge_base["file_names"],
        "file_count": knowledge_base["file_count"],
        "mode": "knowledge_base",
    }

    chat = _append_assistant_turn(chat, question, response_payload)
    _save_chat(session_id, chat)
    response_payload["messages"] = [_serialize_message(chat["chat_id"], message) for message in chat["messages"]]
    response_payload["sources"] = [_serialize_source(chat["chat_id"], source) for source in answer_sources]
    return jsonify(response_payload)


if __name__ == "__main__":
    _load_api_key()
    app.run(**_get_run_settings())
