#!/usr/bin/env python3
"""Run a DDGS text search and emit normalized JSON for the TypeScript extension."""

from __future__ import annotations

import json
import sys
import time

try:
    import certifi
    from ddgs import DDGS
except ImportError:
    print(
        "DDGS is not installed. Run: "
        ".pi/extensions/web-search/.venv/bin/python -m pip install "
        "-r .pi/extensions/web-search/requirements.txt",
        file=sys.stderr,
    )
    raise SystemExit(2)


def fail(message: str, code: int = 1) -> int:
    print(message, file=sys.stderr)
    return code


def main() -> int:
    if len(sys.argv) != 3:
        return fail("Usage: ddgs_bridge.py <query> <max-results>", 2)

    query = sys.argv[1].strip()
    if not query:
        return fail("Search query must not be empty")

    try:
        max_results = int(sys.argv[2])
    except ValueError:
        return fail("max-results must be an integer", 2)
    if not 1 <= max_results <= 20:
        return fail("max-results must be between 1 and 20", 2)

    results = None
    last_error = None
    for attempt in range(3):
        try:
            results = DDGS(timeout=8, verify=certifi.where()).text(
                query,
                max_results=max_results,
                backend="auto",
            )
            break
        except Exception as error:
            last_error = error
            if attempt < 2:
                time.sleep(0.25 * (attempt + 1))

    if results is None:
        return fail(f"DDGS search failed after 3 attempts: {last_error}")

    normalized = []
    for result in results:
        title = result.get("title")
        url = result.get("href")
        description = result.get("body")
        if not isinstance(url, str) or not url.strip():
            continue
        normalized.append(
            {
                "title": title.strip() if isinstance(title, str) else "",
                "url": url.strip(),
                "description": (
                    description.strip() if isinstance(description, str) else ""
                ),
            }
        )

    print(json.dumps(normalized, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
