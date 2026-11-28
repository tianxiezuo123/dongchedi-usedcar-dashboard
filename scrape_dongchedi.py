#!/usr/bin/env python3
"""
懂车帝二手车价格爬虫脚本（默认针对 宝马M3、宝马M4、保时捷911）

功能特性：
1. 调用懂车帝 PC 端二手车列表接口，按车系精确筛选（支持按城市或全国抓取）。
2. 自动拉取懂车帝官方车型配置目录（series_all_json），按 car_id 匹配排量/马力/驱动/车身等配置参数，
   并结合底盘世代与配置规则补齐每台车的详细配置标签。
3. 内置已校验的懂车帝私有区字体（PUA）解码映射表，自动还原售价、指导价、上牌年份与里程。
4. 自动保存带时间戳的行情快照（data/snapshots/ 与 data/latest.json），供 Web 仪表盘计算价格变化幅度。
5. 支持导出 CSV（UTF-8-BOM）、Excel（多 Sheet + 价格统计）与 JSON。
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
import re
import statistics
import sys
import time
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

import requests

API_SH_SKU_LIST = (
    "https://www.dongchedi.com/motor/pc/sh/sh_sku_list"
    "?aid=1839&app_name=auto_web_pc"
)
API_SELECT_SERIES = (
    "https://www.dongchedi.com/motor/pc/car/brand/select_series_v2"
    "?aid=1839&app_name=auto_web_pc"
)
API_SERIES_CATALOG = (
    "https://www.dongchedi.com/motor/car_page/m/v1/series_all_json/"
)

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/130.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Origin": "https://www.dongchedi.com",
    "Referer": (
        "https://www.dongchedi.com/usedcar/"
        "x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-x-1-1-x-x-x-x-x"
    ),
}

PRESET_MODELS: Dict[str, Dict[str, Any]] = {
    "m3": {
        "key": "m3",
        "name": "宝马M3",
        "brand_id": 4,
        "series_id": "135",
    },
    "m4": {
        "key": "m4",
        "name": "宝马M4",
        "brand_id": 4,
        "series_id": "136",
    },
    "911": {
        "key": "911",
        "name": "保时捷911",
        "brand_id": 20,
        "series_id": "157",
    },
}

# 懂车帝二手车价格/里程/年份/城市字段私有区 Unicode (PUA) 字体映射表
FONT_MAP: Dict[int, str] = {
    0xE439: "0",
    0xE54C: "1",
    0xE463: "2",
    0xE49D: "3",
    0xE41D: "4",
    0xE411: "5",
    0xE534: "6",
    0xE3EB: "7",
    0xE4E3: "8",
    0xE45D: "9",
    0xE40A: "万",
    0xE492: "公",
    0xE4A8: "里",
    0xE525: "年",
    0xE45F: "上",
    0xE431: "海",
    0xE4AA: "无",
    0xE42D: "报",
    # 城市名称常用字（用于 brand_source_city_name 为空时的兜底解码）
    0xE3FB: "长",
    0xE423: "都",
    0xE471: "门",
    0xE476: "西",
    0xE479: "常",
    0xE480: "金",
    0xE48C: "明",
    0xE48E: "成",
    0xE49F: "东",
    0xE4B1: "安",
    0xE4C8: "尔",
    0xE4D2: "天",
    0xE4FC: "头",
    0xE520: "中",
    0xE522: "山",
}


@dataclass
class UsedCarRecord:
    target_model: str
    sku_id: str
    car_id: int
    brand_id: int
    brand_name: str
    series_id: int
    series_name: str
    title: str
    car_name: str
    car_year: Optional[int]
    generation: str
    engine_spec: str
    horsepower: str
    drivetrain: str
    transmission: str
    body_style: str
    trim_level: str
    reg_info: str
    reg_year: Optional[int]
    mileage_text: str
    mileage_wan_km: Optional[float]
    sh_price_text: str
    sh_price_wan: Optional[float]
    official_price_text: str
    official_price_wan: Optional[float]
    residual_rate_pct: Optional[float]
    discount_wan: Optional[float]
    city: str
    transfer_cnt: Optional[int]
    car_source_type: str
    authentication_method: str
    tags: str
    image_url: str
    detail_url: str
    scraped_at: str


def decode_dcd_text(
    text: Optional[str],
    unknown_collector: Optional[set] = None,
) -> str:
    """将懂车帝接口返回的 PUA 自定义字体字符还原为可读文本。"""
    if not text:
        return ""
    out: List[str] = []
    for ch in text:
        cp = ord(ch)
        if cp in FONT_MAP:
            out.append(FONT_MAP[cp])
        elif 0xE000 <= cp <= 0xF8FF:
            if unknown_collector is not None:
                unknown_collector.add(f"U+{cp:04X}")
            out.append(f"[U+{cp:04X}]")
        else:
            out.append(ch)
    return "".join(out)


def parse_wan_value(text: str) -> Optional[float]:
    """从 '61.50万' 或 '2.40万公里' 等字符串中解析数值（单位：万）。"""
    if not text:
        return None
    m = re.search(r"(\d+(?:\.\d+)?)\s*万", text)
    if m:
        return float(m.group(1))
    m_km = re.search(r"(\d+(?:\.\d+)?)\s*公里", text)
    if m_km:
        return round(float(m_km.group(1)) / 10000.0, 4)
    return None


def parse_sub_title(sub_title: str) -> Tuple[str, Optional[int], str, Optional[float]]:
    parts = [p.strip() for p in sub_title.split("|")]
    reg_info = parts[0] if len(parts) >= 1 else ""
    mileage_text = parts[1] if len(parts) >= 2 else ""

    reg_year: Optional[int] = None
    m_year = re.search(r"(19\d{2}|20\d{2})\s*年", reg_info)
    if m_year:
        reg_year = int(m_year.group(1))

    mileage_wan_km = parse_wan_value(mileage_text)
    return reg_info, reg_year, mileage_text, mileage_wan_km


def infer_car_specs(
    series_id: int,
    title: str,
    car_name: str,
    car_year: Optional[int],
    catalog_entry: Optional[Dict[str, Any]] = None,
) -> Dict[str, str]:
    """
    结合懂车帝官方车型目录（catalog_entry）与车型命名规则，提取结构化配置信息：
    generation / engine_spec / horsepower / drivetrain / transmission / body_style / trim_level
    """
    full_text = f"{title} {car_name}"
    yr = car_year or 0
    cat_group = str((catalog_entry or {}).get("group") or "")
    cat_tags = [str(t) for t in ((catalog_entry or {}).get("tags") or [])]

    generation = ""
    engine_spec = ""
    horsepower = ""
    drivetrain = ""
    transmission = ""
    body_style = ""
    trim_level = ""

    # 1. 从官方目录的 car_group_list_key (如 "3.0T/510马力") 和 tags (如 ["3.0T", "四驱"]) 提取权威值
    m_hp = re.search(r"(\d{3,4})\s*马力", cat_group)
    if m_hp:
        horsepower = f"{m_hp.group(1)}马力"

    m_disp_cat = re.search(r"(\d\.\d[TL])", cat_group)
    disp = m_disp_cat.group(1) if m_disp_cat else ""
    if not disp:
        for t in cat_tags:
            if re.fullmatch(r"\d\.\d[TL]", t) and not t.startswith("0.0"):
                disp = t
                break
    if not disp:
        m_disp_title = re.search(r"(\d\.\d[TL])", full_text)
        if m_disp_title:
            disp = m_disp_title.group(1)

    for t in cat_tags:
        if "四驱" in t:
            drivetrain = "四驱"
        elif "后驱" in t:
            drivetrain = "后驱"

    # 2. 按目标车系精确判定底盘世代、动力总成、驱动、变速箱与车身形式
    if series_id == 135:  # 宝马 M3
        if yr >= 2021:
            generation = "G81" if ("旅行" in full_text or "Touring" in full_text) else "G80"
            engine_spec = f"{disp or '3.0T'} L6 双涡轮 (S58)"
            if not horsepower:
                if "CS" in full_text:
                    horsepower = "551马力"
                elif yr >= 2025 and ("xDrive" in full_text or "四驱" in full_text or "旅行" in full_text):
                    horsepower = "530马力"
                elif "雷霆" in full_text or "xDrive" in full_text or "Touring" in full_text:
                    horsepower = "510马力"
                else:
                    horsepower = "480马力"
            transmission = "6速手动" if "手动" in full_text else "8速M Steptronic"
        elif 2014 <= yr <= 2020:
            generation = "F80"
            engine_spec = f"{disp or '3.0T'} L6 双涡轮 (S55)"
            if not horsepower:
                horsepower = "450马力" if ("竞速" in full_text or "限量" in full_text or "CS" in full_text) else "431马力"
            transmission = "6速手动" if "手动" in full_text else "7速M DCT双离合"
        elif 2007 <= yr <= 2013:
            if "四门" in full_text:
                generation = "E90"
            elif "敞篷" in full_text:
                generation = "E93"
            else:
                generation = "E92"
            engine_spec = f"{disp or '4.0L'} V8 自吸 (S65)"
            horsepower = horsepower or "420马力"
            transmission = "6速手动" if "手动" in full_text else "7速M DCT双离合"
        else:
            generation = "E46/经典"
            engine_spec = f"{disp or '3.2L'} L6 自吸"
            horsepower = horsepower or "343马力"
            transmission = "手动/SMG"

        if not drivetrain:
            drivetrain = "M xDrive四驱" if ("xDrive" in full_text or "四驱" in full_text or "CS" in full_text or "Touring" in full_text or "旅行" in full_text) else "后驱"
        elif drivetrain == "四驱" and yr >= 2021:
            drivetrain = "M xDrive四驱"

        if "旅行" in full_text or "Touring" in full_text:
            body_style = "旅行版"
        elif "敞篷" in full_text:
            body_style = "敞篷轿跑"
        elif "双门" in full_text:
            body_style = "双门轿跑"
        else:
            body_style = "四门轿车"

        if "CS" in full_text:
            trim_level = "M3 CS"
        elif "旅行" in full_text or "Touring" in full_text:
            trim_level = "M3 Touring"
        elif "限量" in full_text or "周年" in full_text:
            trim_level = "限量版"
        elif "xDrive" in full_text:
            trim_level = "M xDrive 雷霆版"
        elif "雷霆" in full_text:
            trim_level = "雷霆版"
        else:
            trim_level = "标准版"

    elif series_id == 136:  # 宝马 M4
        if yr >= 2021:
            generation = "G83" if "敞篷" in full_text else "G82"
            engine_spec = f"{disp or '3.0T'} L6 双涡轮 (S58)"
            if not horsepower:
                if "CSL" in full_text or "CS" in full_text:
                    horsepower = "551马力"
                elif yr >= 2025 and ("xDrive" in full_text or "四驱" in full_text or "纽博格林" in full_text):
                    horsepower = "530马力"
                elif "雷霆" in full_text or "xDrive" in full_text:
                    horsepower = "510马力"
                else:
                    horsepower = "480马力"
            transmission = "6速手动" if "手动" in full_text else "8速M Steptronic"
        else:
            generation = "F83" if "敞篷" in full_text else "F82"
            engine_spec = f"{disp or '3.0T'} L6 双涡轮 (S55)"
            if not horsepower:
                if "GTS" in full_text:
                    horsepower = "500马力"
                elif "CS" in full_text:
                    horsepower = "460马力"
                elif "竞速" in full_text or "限量" in full_text or "暗夜" in full_text or "车迷" in full_text:
                    horsepower = "450马力"
                else:
                    horsepower = "431马力"
            transmission = "6速手动" if "手动" in full_text else "7速M DCT双离合"

        if not drivetrain:
            drivetrain = "M xDrive四驱" if ("xDrive" in full_text or "四驱" in full_text or "CS" in full_text or "纽博格林" in full_text) else "后驱"
        elif drivetrain == "四驱" and yr >= 2021:
            drivetrain = "M xDrive四驱"

        body_style = "敞篷轿跑" if "敞篷" in full_text else "双门轿跑"

        if "CSL" in full_text:
            trim_level = "M4 CSL"
        elif "CS" in full_text:
            trim_level = "M4 CS"
        elif "纽博格林" in full_text or "限量" in full_text or "周年" in full_text or "KITH" in full_text.upper():
            trim_level = "限量特别版"
        elif "xDrive" in full_text:
            trim_level = "M xDrive 雷霆版"
        elif "雷霆" in full_text:
            trim_level = "雷霆版"
        elif "竞速" in full_text:
            trim_level = "竞速套装"
        else:
            trim_level = "标准版"

    elif series_id == 157:  # 保时捷 911
        if yr >= 2025:
            generation = "992.2"
        elif 2019 <= yr <= 2024:
            generation = "992.1"
        elif 2016 <= yr <= 2018:
            generation = "991.2"
        elif 2012 <= yr <= 2015:
            generation = "991.1"
        elif 2005 <= yr <= 2011:
            generation = "997"
        else:
            generation = "996/经典"

        # 发动机与马力
        if not disp:
            if "Turbo" in full_text:
                disp = "3.7T" if yr >= 2020 else "3.8T"
            elif "GT3" in full_text:
                disp = "4.0L"
            elif "GT2" in full_text:
                disp = "3.8T"
            elif "GTS" in full_text and yr >= 2025:
                disp = "3.6T"
            elif yr >= 2016:
                disp = "3.0T"
            elif "S" in full_text:
                disp = "3.8L"
            else:
                disp = "3.4L"

        is_turbo = disp.endswith("T")
        if "GTS" in full_text and disp == "3.6T":
            engine_spec = "3.6T H6 T-Hybrid 混动"
        elif is_turbo:
            engine_spec = f"{disp} H6 双涡轮"
        else:
            engine_spec = f"{disp} H6 水平对置自吸"

        if not horsepower:
            if "GT2 RS" in full_text:
                horsepower = "700马力"
            elif "Turbo S" in full_text:
                horsepower = "650马力" if yr >= 2020 else "581马力"
            elif "Turbo" in full_text:
                horsepower = "580马力" if yr >= 2020 else "540马力"
            elif "GT3 RS" in full_text:
                horsepower = "525马力" if yr >= 2022 else "520马力"
            elif "GT3" in full_text:
                horsepower = "510马力" if yr >= 2021 else "500马力"
            elif "Dakar" in full_text:
                horsepower = "480马力"
            elif "GTS" in full_text:
                horsepower = "541马力" if yr >= 2025 else ("480马力" if yr >= 2021 else "450马力")
            elif "Carrera S" in full_text or "Carrera 4S" in full_text or "Targa 4S" in full_text:
                horsepower = "450马力" if yr >= 2019 else ("420马力" if yr >= 2016 else "400马力")
            elif yr >= 2025:
                horsepower = "394马力"
            elif yr >= 2019:
                horsepower = "385马力"
            elif yr >= 2016:
                horsepower = "370马力"
            else:
                horsepower = "350马力"

        if not drivetrain:
            if (
                "4" in re.sub(r"4\.0", "", full_text)
                and any(k in full_text for k in ("Carrera 4", "Targa 4", "4S", "4 GTS"))
            ) or "Turbo" in full_text or "Dakar" in full_text:
                drivetrain = "四驱"
            else:
                drivetrain = "后置后驱"
        elif drivetrain == "后驱":
            drivetrain = "后置后驱"

        if "手动" in full_text:
            transmission = "7速/6速手动"
        elif yr >= 2019 and "GT3" not in full_text:
            transmission = "8速PDK双离合"
        else:
            transmission = "7速PDK双离合"

        if "Targa" in full_text:
            body_style = "Targa敞篷"
        elif "Cabriolet" in full_text or "敞篷" in full_text or "Speedster" in full_text:
            body_style = "软顶敞篷"
        else:
            body_style = "硬顶跑车"

        for key in [
            "GT2 RS",
            "GT3 RS",
            "GT3",
            "Turbo S",
            "Turbo",
            "Dakar",
            "S/T",
            "Targa 4 GTS",
            "Targa 4S",
            "Targa 4",
            "Carrera 4 GTS",
            "Carrera GTS",
            "Carrera 4S",
            "Carrera S",
            "Carrera 4",
            "Carrera T",
            "Carrera",
        ]:
            if key.lower() in full_text.lower():
                trim_level = key
                break
        if not trim_level:
            trim_level = "特别版/其他"
    else:
        generation = f"{yr}款" if yr else "-"
        engine_spec = disp or "-"
        horsepower = horsepower or "-"
        drivetrain = drivetrain or "-"
        transmission = "手动" if "手动" in full_text else "自动"
        body_style = "敞篷" if "敞篷" in full_text else "标准车身"
        trim_level = car_name or "-"

    return {
        "generation": generation,
        "engine_spec": engine_spec,
        "horsepower": horsepower,
        "drivetrain": drivetrain,
        "transmission": transmission,
        "body_style": body_style,
        "trim_level": trim_level,
    }


class DongchediUsedCarScraper:
    def __init__(
        self,
        delay_min: float = 1.1,
        delay_max: float = 2.2,
        timeout: int = 15,
        max_retries: int = 4,
        cookie: Optional[str] = None,
    ) -> None:
        self.delay_min = delay_min
        self.delay_max = delay_max
        self.timeout = timeout
        self.max_retries = max_retries
        self.unknown_pua: set[str] = set()
        self.catalog_cache: Dict[int, Dict[int, Dict[str, Any]]] = {}

        self.session = requests.Session()
        self.session.headers.update(DEFAULT_HEADERS)
        if cookie:
            self.session.headers["Cookie"] = cookie

    def _sleep(self) -> None:
        if self.delay_max > 0:
            time.sleep(random.uniform(self.delay_min, self.delay_max))

    def _post_form(self, url: str, data: Dict[str, Any]) -> Dict[str, Any]:
        last_err: Optional[Exception] = None
        for attempt in range(1, self.max_retries + 1):
            try:
                resp = self.session.post(url, data=data, timeout=self.timeout)
                if resp.status_code == 200 and resp.text.strip():
                    payload = resp.json()
                    if payload.get("status") in (0, None):
                        return payload
                    raise RuntimeError(
                        f"API status={payload.get('status')} message={payload.get('message')}"
                    )

                wait_s = min(30.0, (2 ** attempt) + random.uniform(0.5, 2.0))
                print(
                    f"  [重试 {attempt}/{self.max_retries}] HTTP {resp.status_code} "
                    f"(len={len(resp.text)}), 等待 {wait_s:.1f}s...",
                    file=sys.stderr,
                )
                time.sleep(wait_s)
            except (requests.RequestException, ValueError, RuntimeError) as exc:
                last_err = exc
                wait_s = min(30.0, (2 ** attempt) + random.uniform(0.5, 2.0))
                print(
                    f"  [重试 {attempt}/{self.max_retries}] 请求异常: {exc}, 等待 {wait_s:.1f}s...",
                    file=sys.stderr,
                )
                time.sleep(wait_s)
        raise RuntimeError(f"请求失败（已重试 {self.max_retries} 次）: {last_err}")

    def fetch_series_catalog(self, series_id: int) -> Dict[int, Dict[str, Any]]:
        """拉取懂车帝官方车系配置目录（按 car_id 索引，含排量/马力/驱动/价格）。"""
        if series_id in self.catalog_cache:
            return self.catalog_cache[series_id]

        mapping: Dict[int, Dict[str, Any]] = {}
        try:
            resp = self.session.get(
                API_SERIES_CATALOG,
                params={
                    "series_id": series_id,
                    "city_name": "北京",
                    "show_city_price": 1,
                },
                timeout=self.timeout,
            )
            if resp.status_code == 200 and resp.text.strip():
                data = resp.json().get("data") or {}
                for bucket in ("online", "offline"):
                    current_group = ""
                    for entry in data.get(bucket) or []:
                        et = str(entry.get("type"))
                        info = entry.get("info") or {}
                        if et == "1036":
                            current_group = str(info.get("name") or "")
                        elif et == "1037":
                            cid = info.get("id") or info.get("car_id")
                            if cid:
                                mapping[int(cid)] = {
                                    "name": info.get("name") or "",
                                    "group": info.get("car_group_list_key")
                                    or current_group,
                                    "tags": info.get("tags") or [],
                                    "price": info.get("price") or "",
                                }
        except Exception as exc:
            print(
                f"  [提示] 拉取官方车型目录 series_id={series_id} 失败（将使用内置规则解析）: {exc}",
                file=sys.stderr,
            )

        self.catalog_cache[series_id] = mapping
        return mapping

    def lookup_series(self, brand_id: int, keyword: str = "") -> List[Dict[str, Any]]:
        """查询指定品牌下的所有车系 ID。"""
        results: List[Dict[str, Any]] = []
        page = 1
        while True:
            payload = self._post_form(
                API_SELECT_SERIES,
                {
                    "brand": brand_id,
                    "limit": 100,
                    "page": page,
                    "is_refresh": 1,
                    "city_name": "北京",
                },
            )
            series_list = payload.get("data", {}).get("series") or []
            if not series_list:
                break
            for item in series_list:
                name = str(item.get("outter_name", ""))
                if not keyword or keyword.lower() in name.lower():
                    results.append(
                        {
                            "brand_id": item.get("brand_id"),
                            "brand_name": item.get("brand_name"),
                            "series_id": item.get("id"),
                            "series_name": name,
                        }
                    )
            if len(series_list) < 100:
                break
            page += 1
            self._sleep()
        return results

    def _parse_item(
        self,
        item: Dict[str, Any],
        target_model: str,
        scraped_at: str,
        catalog_map: Dict[int, Dict[str, Any]],
    ) -> UsedCarRecord:
        sku_id = str(item.get("sku_id", ""))
        car_id = int(item.get("car_id") or 0)
        series_id = int(item.get("series_id") or 0)
        title = str(item.get("title") or "")
        car_name = str(item.get("car_name") or "")

        sh_price_text = decode_dcd_text(item.get("sh_price"), self.unknown_pua)
        official_price_text = decode_dcd_text(
            item.get("official_price"), self.unknown_pua
        )
        sub_title = decode_dcd_text(item.get("sub_title"), self.unknown_pua)

        sh_price_wan = parse_wan_value(sh_price_text)
        official_price_wan = parse_wan_value(official_price_text)
        residual_rate_pct: Optional[float] = None
        discount_wan: Optional[float] = None
        if sh_price_wan is not None and official_price_wan and official_price_wan > 0:
            residual_rate_pct = round(sh_price_wan / official_price_wan * 100.0, 1)
            discount_wan = round(official_price_wan - sh_price_wan, 2)

        reg_info, reg_year, mileage_text, mileage_wan_km = parse_sub_title(sub_title)

        city = (item.get("brand_source_city_name") or "").strip()
        if not city:
            city = decode_dcd_text(item.get("car_source_city_name")).strip()

        raw_tags = item.get("tags") or []
        tag_texts = [
            str(t.get("text", "")).strip()
            for t in raw_tags
            if isinstance(t, dict) and t.get("text")
        ]

        car_year_raw = item.get("car_year")
        car_year = int(car_year_raw) if str(car_year_raw).isdigit() else None

        transfer_raw = item.get("transfer_cnt")
        transfer_cnt = (
            int(transfer_raw)
            if transfer_raw is not None and str(transfer_raw).lstrip("-").isdigit()
            else None
        )

        specs = infer_car_specs(
            series_id=series_id,
            title=title,
            car_name=car_name,
            car_year=car_year,
            catalog_entry=catalog_map.get(car_id),
        )

        return UsedCarRecord(
            target_model=target_model,
            sku_id=sku_id,
            car_id=car_id,
            brand_id=int(item.get("brand_id") or 0),
            brand_name=str(item.get("brand_name") or ""),
            series_id=series_id,
            series_name=str(item.get("series_name") or ""),
            title=title,
            car_name=car_name,
            car_year=car_year,
            generation=specs["generation"],
            engine_spec=specs["engine_spec"],
            horsepower=specs["horsepower"],
            drivetrain=specs["drivetrain"],
            transmission=specs["transmission"],
            body_style=specs["body_style"],
            trim_level=specs["trim_level"],
            reg_info=reg_info,
            reg_year=reg_year,
            mileage_text=mileage_text,
            mileage_wan_km=mileage_wan_km,
            sh_price_text=sh_price_text,
            sh_price_wan=sh_price_wan,
            official_price_text=official_price_text,
            official_price_wan=official_price_wan,
            residual_rate_pct=residual_rate_pct,
            discount_wan=discount_wan,
            city=city,
            transfer_cnt=transfer_cnt,
            car_source_type=str(item.get("car_source_type") or ""),
            authentication_method=str(item.get("authentication_method") or ""),
            tags=" | ".join(tag_texts),
            image_url=str(item.get("image") or ""),
            detail_url=f"https://www.dongchedi.com/usedcar/{sku_id}" if sku_id else "",
            scraped_at=scraped_at,
        )

    def fetch_series(
        self,
        name: str,
        brand_id: int,
        series_id: str,
        city: str = "全国",
        limit: int = 60,
        max_pages: int = 0,
        progress_cb: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> List[UsedCarRecord]:
        """抓取单个车系的全部（或前 max_pages 页）二手车源。"""
        records: List[UsedCarRecord] = []
        seen_skus: set[str] = set()
        page = 1
        total_reported: Optional[int] = None
        scraped_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

        print(
            f"\n>>> 开始抓取 [{name}] (brand={brand_id}, series_ids={series_id}, 城市={city})"
        )
        catalog_map = self.fetch_series_catalog(int(series_id))
        if catalog_map:
            print(f"  已加载官方配置目录: {len(catalog_map)} 个年款配置")

        while True:
            if max_pages > 0 and page > max_pages:
                print(f"  已达到最大页数限制 (--max-pages={max_pages})，停止翻页。")
                break

            form_data = {
                "brand": brand_id,
                "series_ids": str(series_id),
                "sh_city_name": city,
                "page": page,
                "limit": limit,
            }
            payload = self._post_form(API_SH_SKU_LIST, form_data)
            data = payload.get("data") or {}
            items = data.get("search_sh_sku_info_list") or []
            has_more = bool(data.get("has_more"))
            if total_reported is None:
                total_reported = data.get("total")
                est_pages = (
                    math.ceil(total_reported / limit)
                    if isinstance(total_reported, int) and limit > 0
                    else "?"
                )
                print(f"  平台报告车源总数: {total_reported} 条（约 {est_pages} 页）")

            if not items:
                print(f"  第 {page} 页无数据，抓取结束。")
                break

            new_count = 0
            for item in items:
                rec = self._parse_item(
                    item,
                    target_model=name,
                    scraped_at=scraped_at,
                    catalog_map=catalog_map,
                )
                if rec.sku_id and rec.sku_id in seen_skus:
                    continue
                if rec.sku_id:
                    seen_skus.add(rec.sku_id)
                records.append(rec)
                new_count += 1

            print(
                f"  第 {page} 页: 获取 {len(items)} 条，新增 {new_count} 条，"
                f"累计 {len(records)} 条"
            )
            if progress_cb:
                progress_cb(
                    {
                        "model": name,
                        "page": page,
                        "total_reported": total_reported,
                        "fetched_model": len(records),
                    }
                )

            if not has_more or new_count == 0:
                break

            page += 1
            self._sleep()

        return records


def build_summary_rows(records: List[UsedCarRecord]) -> List[Dict[str, Any]]:
    grouped: Dict[str, List[UsedCarRecord]] = {}
    for r in records:
        grouped.setdefault(r.target_model, []).append(r)

    summary_rows: List[Dict[str, Any]] = []
    for model_name, items in grouped.items():
        prices = sorted(r.sh_price_wan for r in items if r.sh_price_wan is not None)
        residuals = [
            r.residual_rate_pct for r in items if r.residual_rate_pct is not None
        ]
        mileages = [r.mileage_wan_km for r in items if r.mileage_wan_km is not None]
        if not prices:
            continue
        summary_rows.append(
            {
                "车型": model_name,
                "车源数": len(items),
                "有效报价数": len(prices),
                "最低价(万)": round(min(prices), 2),
                "中位价(万)": round(statistics.median(prices), 2),
                "均价(万)": round(statistics.mean(prices), 2),
                "最高价(万)": round(max(prices), 2),
                "极差(万)": round(max(prices) - min(prices), 2),
                "平均里程(万公里)": (
                    round(statistics.mean(mileages), 2) if mileages else None
                ),
                "平均残值率(%)": (
                    round(statistics.mean(residuals), 1) if residuals else None
                ),
            }
        )
    return summary_rows


def print_summary(records: List[UsedCarRecord]) -> None:
    summary_rows = build_summary_rows(records)
    if not summary_rows:
        print("\n暂无有效报价数据可统计。")
        return

    print("\n" + "=" * 98)
    print("二手车价格汇总统计（单位：万元 / 万公里）")
    print("=" * 98)
    header = (
        f"{'车型':<10} {'车源数':>6} {'最低价':>8} {'中位价':>8} "
        f"{'均价':>8} {'最高价':>8} {'极差':>8} {'均里程':>8} {'均残值率':>8}"
    )
    print(header)
    print("-" * 98)
    for row in summary_rows:
        avg_m = (
            f"{row['平均里程(万公里)']:.2f}"
            if row["平均里程(万公里)"] is not None
            else "-"
        )
        avg_r = (
            f"{row['平均残值率(%)']:.1f}%"
            if row["平均残值率(%)"] is not None
            else "-"
        )
        print(
            f"{row['车型']:<10} {row['车源数']:>6d} "
            f"{row['最低价(万)']:>8.2f} {row['中位价(万)']:>8.2f} "
            f"{row['均价(万)']:>8.2f} {row['最高价(万)']:>8.2f} "
            f"{row['极差(万)']:>8.2f} {avg_m:>8} {avg_r:>8}"
        )
    print("=" * 98)


def save_snapshot(
    records: List[UsedCarRecord],
    city: str = "全国",
    data_dir: Optional[Path] = None,
) -> Path:
    """保存供 Web 仪表盘使用的行情快照（latest.json + snapshots/snapshot_*.json）。"""
    base_dir = data_dir or (Path(__file__).resolve().parent / "data")
    snap_dir = base_dir / "snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)

    now = datetime.now()
    ts_iso = now.strftime("%Y-%m-%d %H:%M:%S")
    ts_file = now.strftime("%Y%m%d_%H%M%S")

    snapshot_obj = {
        "captured_at": ts_iso,
        "city": city,
        "count": len(records),
        "summary": build_summary_rows(records),
        "records": [asdict(r) for r in records],
    }

    snap_path = snap_dir / f"snapshot_{ts_file}.json"
    with snap_path.open("w", encoding="utf-8") as f:
        json.dump(snapshot_obj, f, ensure_ascii=False, indent=2)

    latest_path = base_dir / "latest.json"
    with latest_path.open("w", encoding="utf-8") as f:
        json.dump(snapshot_obj, f, ensure_ascii=False, indent=2)

    return snap_path


def export_csv(records: List[UsedCarRecord], path: Path) -> None:
    if not records:
        return
    fieldnames = list(asdict(records[0]).keys())
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for rec in records:
            writer.writerow(asdict(rec))


def export_json(records: List[UsedCarRecord], path: Path) -> None:
    with path.open("w", encoding="utf-8") as f:
        json.dump(
            [asdict(r) for r in records],
            f,
            ensure_ascii=False,
            indent=2,
        )


def export_xlsx(records: List[UsedCarRecord], path: Path) -> None:
    try:
        import pandas as pd
    except ImportError as exc:
        raise RuntimeError(
            "导出 Excel 需要安装 pandas 和 openpyxl：pip install pandas openpyxl"
        ) from exc

    df = pd.DataFrame([asdict(r) for r in records])
    summary_df = pd.DataFrame(build_summary_rows(records))

    cn_columns = {
        "target_model": "目标车型",
        "sku_id": "车源SKU_ID",
        "car_id": "车型配置ID",
        "brand_id": "品牌ID",
        "brand_name": "品牌",
        "series_id": "车系ID",
        "series_name": "车系",
        "title": "车型标题",
        "car_name": "版本名称",
        "car_year": "年款",
        "generation": "底盘世代",
        "engine_spec": "发动机",
        "horsepower": "马力",
        "drivetrain": "驱动形式",
        "transmission": "变速箱",
        "body_style": "车身形式",
        "trim_level": "细分版本",
        "reg_info": "上牌信息",
        "reg_year": "上牌年份",
        "mileage_text": "里程文本",
        "mileage_wan_km": "表显里程(万公里)",
        "sh_price_text": "二手报价文本",
        "sh_price_wan": "二手报价(万元)",
        "official_price_text": "指导价文本",
        "official_price_wan": "新车指导价(万元)",
        "residual_rate_pct": "残值率(%)",
        "discount_wan": "较新车省(万元)",
        "city": "城市",
        "transfer_cnt": "过户次数",
        "car_source_type": "车源类型",
        "authentication_method": "认证方式",
        "tags": "标签",
        "image_url": "封面图",
        "detail_url": "详情页链接",
        "scraped_at": "抓取时间",
    }

    with pd.ExcelWriter(path, engine="openpyxl") as writer:
        summary_df.to_excel(writer, sheet_name="价格汇总", index=False)
        df.rename(columns=cn_columns).to_excel(
            writer, sheet_name="全部车源", index=False
        )
        for model_name, sub_df in df.groupby("target_model", sort=False):
            sheet_name = re.sub(r"[\\/*?:\[\]]", "_", str(model_name))[:31]
            sub_df.sort_values(
                by=["car_year", "sh_price_wan"],
                ascending=[False, True],
                na_position="last",
            ).rename(columns=cn_columns).to_excel(
                writer, sheet_name=sheet_name, index=False
            )

        for ws in writer.sheets.values():
            for col_cells in ws.columns:
                max_len = 0
                col_letter = col_cells[0].column_letter
                for cell in col_cells[:200]:
                    val = str(cell.value or "")
                    width = sum(2 if ord(c) > 127 else 1 for c in val)
                    max_len = max(max_len, width)
                ws.column_dimensions[col_letter].width = min(max_len + 4, 52)


def parse_custom_series(specs: Iterable[str]) -> List[Dict[str, Any]]:
    parsed: List[Dict[str, Any]] = []
    for raw in specs:
        parts = raw.split(":")
        if len(parts) != 3 or not parts[1].isdigit():
            raise argparse.ArgumentTypeError(
                f"自定义车系格式错误: '{raw}'，应为 '车型名:brand_id:series_id'，例如 '宝马M2:4:141'"
            )
        parsed.append(
            {
                "name": parts[0].strip(),
                "brand_id": int(parts[1]),
                "series_id": parts[2].strip(),
            }
        )
    return parsed


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="懂车帝二手车价格爬虫（默认抓取 宝马M3、宝马M4、保时捷911）"
    )
    parser.add_argument(
        "--models",
        nargs="+",
        choices=list(PRESET_MODELS.keys()),
        default=["m3", "m4", "911"],
        help="要抓取的预设车型，默认全部：m3 m4 911",
    )
    parser.add_argument(
        "--series",
        nargs="*",
        default=[],
        help="额外自定义车型，格式为 '名称:brand_id:series_id'",
    )
    parser.add_argument(
        "--city",
        default="全国",
        help="车源城市筛选，默认 '全国'",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=60,
        help="每页抓取数量（默认 60）",
    )
    parser.add_argument(
        "--max-pages",
        type=int,
        default=0,
        help="每个车系最多抓取页数（0 表示抓取全部页，默认 0）",
    )
    parser.add_argument(
        "--delay-min",
        type=float,
        default=1.0,
        help="相邻请求的最小等待秒数（默认 1.0）",
    )
    parser.add_argument(
        "--delay-max",
        type=float,
        default=2.0,
        help="相邻请求的最大等待秒数（默认 2.0）",
    )
    parser.add_argument(
        "--cookie",
        default=None,
        help="可选：手动传入浏览器 Cookie 字符串",
    )
    parser.add_argument(
        "--out-dir",
        default="output",
        help="结果输出目录（默认 ./output）",
    )
    parser.add_argument(
        "--formats",
        nargs="+",
        choices=["csv", "xlsx", "json"],
        default=["csv", "xlsx"],
        help="导出文件格式（默认 csv xlsx）",
    )
    parser.add_argument(
        "--no-snapshot",
        action="store_true",
        help="不写入 data/latest.json 快照",
    )
    parser.add_argument(
        "--lookup-brand",
        type=int,
        default=None,
        help="辅助模式：仅查询指定 brand_id 下的车系列表并退出",
    )
    parser.add_argument(
        "--lookup-keyword",
        default="",
        help="配合 --lookup-brand 使用，按关键词过滤车系名",
    )
    return parser


def main() -> int:
    parser = build_arg_parser()
    args = parser.parse_args()

    scraper = DongchediUsedCarScraper(
        delay_min=args.delay_min,
        delay_max=args.delay_max,
        cookie=args.cookie,
    )

    if args.lookup_brand is not None:
        rows = scraper.lookup_series(args.lookup_brand, args.lookup_keyword)
        print(f"brand_id={args.lookup_brand} 共匹配 {len(rows)} 个车系：")
        for r in rows:
            print(
                f"  series_id={r['series_id']:<6} | {r['brand_name']} - {r['series_name']}"
            )
        return 0

    targets: List[Dict[str, Any]] = [PRESET_MODELS[k] for k in args.models]
    if args.series:
        targets.extend(parse_custom_series(args.series))

    all_records: List[UsedCarRecord] = []
    try:
        for idx, target in enumerate(targets):
            if idx > 0:
                scraper._sleep()
            recs = scraper.fetch_series(
                name=target["name"],
                brand_id=target["brand_id"],
                series_id=target["series_id"],
                city=args.city,
                limit=args.limit,
                max_pages=args.max_pages,
            )
            all_records.extend(recs)
    except KeyboardInterrupt:
        print("\n[中断] 收到 Ctrl+C，正在保存已抓取的部分数据...", file=sys.stderr)
    except Exception as exc:
        print(f"\n[错误] 抓取过程中发生异常: {exc}", file=sys.stderr)
        if not all_records:
            return 1
        print("[提示] 将保存异常前已成功抓取的数据。", file=sys.stderr)

    if not all_records:
        print("未抓取到任何二手车数据。")
        return 1

    print_summary(all_records)

    if not args.no_snapshot:
        snap_path = save_snapshot(all_records, city=args.city)
        print(f"\n已更新 Web 行情快照: {snap_path.resolve()}")

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    prefix = f"dongchedi_usedcar_{args.city}_{ts}"

    saved_files: List[Path] = []
    if "csv" in args.formats:
        p = out_dir / f"{prefix}.csv"
        export_csv(all_records, p)
        saved_files.append(p)
    if "xlsx" in args.formats:
        p = out_dir / f"{prefix}.xlsx"
        export_xlsx(all_records, p)
        saved_files.append(p)
    if "json" in args.formats:
        p = out_dir / f"{prefix}.json"
        export_json(all_records, p)
        saved_files.append(p)

    print("导出完成：")
    for p in saved_files:
        print(f"  - {p.resolve()}")

    if scraper.unknown_pua:
        print(
            "\n[警告] 价格/里程字段中发现未映射的私有区字体编码："
            f"{sorted(scraper.unknown_pua)}",
            file=sys.stderr,
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
