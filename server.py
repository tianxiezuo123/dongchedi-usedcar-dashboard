#!/usr/bin/env python3
"""
懂车帝二手车行情看板本地 Web 服务（零第三方 Web 框架依赖）

提供：
- 静态前端：web/index.html, web/styles.css, web/app.js
- REST API：
  - GET  /api/data            返回最新快照全部车源 + 历史快照摘要列表（供首页与第二页无刷新联动）
  - POST /api/refresh         后台触发一次实时抓取，抓取完成后自动保存新快照
  - GET  /api/refresh/status  查询后台抓取任务状态与进度
  - GET  /api/export.csv      导出当前快照为 UTF-8-BOM CSV 文件
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import mimetypes
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

from scrape_dongchedi import (
    PRESET_MODELS,
    DongchediUsedCarScraper,
    UsedCarRecord,
    save_snapshot,
)

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
DATA_DIR = BASE_DIR / "data"
SNAPSHOT_DIR = DATA_DIR / "snapshots"
LATEST_PATH = DATA_DIR / "latest.json"

REFRESH_LOCK = threading.Lock()
REFRESH_STATE: Dict[str, Any] = {
    "running": False,
    "started_at": None,
    "finished_at": None,
    "city": "全国",
    "max_pages": 0,
    "current_model": "",
    "current_page": 0,
    "fetched_total": 0,
    "message": "空闲",
    "error": None,
}


def _load_latest_snapshot() -> Dict[str, Any]:
    if not LATEST_PATH.exists():
        return {
            "captured_at": None,
            "city": "全国",
            "count": 0,
            "summary": [],
            "records": [],
        }
    with LATEST_PATH.open("r", encoding="utf-8") as f:
        return json.load(f)


def _load_snapshot_history(limit: int = 30) -> List[Dict[str, Any]]:
    """读取所有历史快照的轻量级摘要，用于首页展示多期价格变动幅度。"""
    if not SNAPSHOT_DIR.exists():
        return []
    files = sorted(SNAPSHOT_DIR.glob("snapshot_*.json"))[-limit:]
    history: List[Dict[str, Any]] = []
    for path in files:
        try:
            with path.open("r", encoding="utf-8") as f:
                snap = json.load(f)
            by_model: Dict[str, Dict[str, Any]] = {}
            for row in snap.get("summary") or []:
                m = row.get("车型")
                if m:
                    by_model[m] = {
                        "count": row.get("车源数"),
                        "min": row.get("最低价(万)"),
                        "median": row.get("中位价(万)"),
                        "mean": row.get("均价(万)"),
                        "max": row.get("最高价(万)"),
                        "spread": row.get("极差(万)"),
                        "residual": row.get("平均残值率(%)"),
                    }
            history.append(
                {
                    "id": path.stem,
                    "captured_at": snap.get("captured_at"),
                    "city": snap.get("city", "全国"),
                    "count": snap.get("count", 0),
                    "models": by_model,
                }
            )
        except Exception:
            continue
    return history


def _run_refresh_job(city: str, max_pages: int) -> None:
    global REFRESH_STATE
    scraper = DongchediUsedCarScraper(delay_min=0.9, delay_max=1.8)
    all_records: List[UsedCarRecord] = []

    try:
        targets = [PRESET_MODELS["m3"], PRESET_MODELS["m4"], PRESET_MODELS["911"]]
        for idx, target in enumerate(targets):
            if idx > 0:
                scraper._sleep()
            with REFRESH_LOCK:
                REFRESH_STATE["current_model"] = target["name"]
                REFRESH_STATE["current_page"] = 1
                REFRESH_STATE["message"] = f"正在抓取 {target['name']}..."

            def on_progress(info: Dict[str, Any]) -> None:
                with REFRESH_LOCK:
                    REFRESH_STATE["current_model"] = info["model"]
                    REFRESH_STATE["current_page"] = info["page"]
                    REFRESH_STATE["fetched_total"] = len(all_records) + info["fetched_model"]
                    total_rep = info.get("total_reported") or "?"
                    REFRESH_STATE["message"] = (
                        f"正在抓取 {info['model']} 第 {info['page']} 页"
                        f"（本车型 {info['fetched_model']}/{total_rep} 台）"
                    )

            recs = scraper.fetch_series(
                name=target["name"],
                brand_id=target["brand_id"],
                series_id=target["series_id"],
                city=city,
                limit=60,
                max_pages=max_pages,
                progress_cb=on_progress,
            )
            all_records.extend(recs)

        if all_records:
            save_snapshot(all_records, city=city, data_dir=DATA_DIR)

        with REFRESH_LOCK:
            REFRESH_STATE["running"] = False
            REFRESH_STATE["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
            REFRESH_STATE["fetched_total"] = len(all_records)
            REFRESH_STATE["message"] = f"抓取完成，共更新 {len(all_records)} 条车源数据"
            REFRESH_STATE["error"] = None
    except Exception as exc:
        with REFRESH_LOCK:
            REFRESH_STATE["running"] = False
            REFRESH_STATE["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
            REFRESH_STATE["error"] = str(exc)
            REFRESH_STATE["message"] = f"抓取失败: {exc}"


class DashboardHandler(BaseHTTPRequestHandler):
    server_version = "DongchediDashboard/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        # 简洁请求日志
        print(f"[{self.log_date_time_string()}] {format % args}")

    def _send_json(self, obj: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path: Path) -> None:
        if not path.exists() or not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        mime, _ = mimetypes.guess_type(str(path))
        if path.suffix == ".css":
            mime = "text/css; charset=utf-8"
        elif path.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif path.suffix == ".html":
            mime = "text/html; charset=utf-8"
        elif not mime:
            mime = "application/octet-stream"

        data = path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        route = parsed.path

        if route == "/api/data":
            latest = _load_latest_snapshot()
            history = _load_snapshot_history()
            with REFRESH_LOCK:
                refresh_info = dict(REFRESH_STATE)
            self._send_json(
                {
                    "captured_at": latest.get("captured_at"),
                    "city": latest.get("city", "全国"),
                    "count": latest.get("count", 0),
                    "records": latest.get("records", []),
                    "history": history,
                    "refresh": refresh_info,
                }
            )
            return

        if route == "/api/refresh/status":
            with REFRESH_LOCK:
                self._send_json(dict(REFRESH_STATE))
            return

        if route == "/api/export.csv":
            latest = _load_latest_snapshot()
            records = latest.get("records") or []
            qs = parse_qs(parsed.query)
            model_filter = (qs.get("model") or [""])[0]
            if model_filter and model_filter != "ALL":
                records = [r for r in records if r.get("target_model") == model_filter]

            buf = io.StringIO()
            if records:
                writer = csv.DictWriter(buf, fieldnames=list(records[0].keys()))
                writer.writeheader()
                writer.writerows(records)
            csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self.send_header(
                "Content-Disposition",
                'attachment; filename="dongchedi_m3_m4_911.csv"',
            )
            self.send_header("Content-Length", str(len(csv_bytes)))
            self.end_headers()
            self.wfile.write(csv_bytes)
            return

        # 静态资源路由
        if route in ("/", "/index.html"):
            self._send_file(WEB_DIR / "index.html")
            return

        rel = route.lstrip("/")
        candidate = (WEB_DIR / rel).resolve()
        if str(candidate).startswith(str(WEB_DIR.resolve())) and candidate.is_file():
            self._send_file(candidate)
            return

        self.send_error(HTTPStatus.NOT_FOUND, "Not found")

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path != "/api/refresh":
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return

        length = int(self.headers.get("Content-Length") or "0")
        raw_body = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw_body.decode("utf-8") or "{}")
        except ValueError:
            body = {}

        city = str(body.get("city") or "全国").strip() or "全国"
        try:
            max_pages = int(body.get("max_pages") or 0)
        except (TypeError, ValueError):
            max_pages = 0

        with REFRESH_LOCK:
            if REFRESH_STATE["running"]:
                self._send_json(
                    {"started": False, "state": dict(REFRESH_STATE)},
                    status=HTTPStatus.CONFLICT,
                )
                return
            REFRESH_STATE.update(
                {
                    "running": True,
                    "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "finished_at": None,
                    "city": city,
                    "max_pages": max_pages,
                    "current_model": "初始化中",
                    "current_page": 0,
                    "fetched_total": 0,
                    "message": "正在启动懂车帝实时采集...",
                    "error": None,
                }
            )

        t = threading.Thread(
            target=_run_refresh_job, args=(city, max_pages), daemon=True
        )
        t.start()
        with REFRESH_LOCK:
            self._send_json({"started": True, "state": dict(REFRESH_STATE)})


def main() -> int:
    parser = argparse.ArgumentParser(description="懂车帝性能车二手行情看板 Web 服务")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1）")
    parser.add_argument("--port", type=int, default=8765, help="监听端口（默认 8765）")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), DashboardHandler)
    print(f"懂车帝二手车行情看板已启动: http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭服务...")
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
