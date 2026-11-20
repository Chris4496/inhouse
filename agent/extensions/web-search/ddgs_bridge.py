#!/usr/bin/env python3
"""Run a DDGS text search and emit normalized JSON for the TypeScript extension."""

from __future__ import annotations

import json
import sys

try:
    import certifi
    from ddgs import DDGS
    from ddgs.engines import ENGINES
    from ddgs.engines.yahoo import Yahoo
    from ddgs.exceptions import DDGSException
except ImportError:
    print(
        "DDGS is not installed in the app's Python runtime. "
        'Rebuild it with "npm run bundle -- --only python".',
        file=sys.stderr,
    )
    raise SystemExit(2)


class YahooWeb(Yahoo):
    """Keep each organic result together across Yahoo's two HTML layouts."""

    # The pinned DDGS adapter matches desktop containers only. Scoping the
    # desktop fields to direct children also excludes nested related results.
    items_xpath = (
        "//div[contains(concat(' ', normalize-space(@class), ' '), ' relsrch ')]"
        " | //div[contains(concat(' ', normalize-space(@class), ' '), ' grp-talgo ')]"
    )
    elements_xpath = {
        "title": (
            "(./div[contains(@class, 'compTitle')]//h3)[1]"
            "//text()[not(ancestor::span[contains(@class, 'title-url')])]"
        ),
        "href": (
            "(./div[contains(@class, 'compTitle')]//h3/ancestor::a[1]/@href"
            " | ./div[contains(@class, 'compTitle')]//h3/a[contains(@class, 's-title')]/@href)[1]"
        ),
        "body": (
            "./div[contains(@class, 'compText')][1]//text()"
            " | following-sibling::div[1][contains(@class, 'grp-talgo-ext')]"
            "/div[contains(@class, 'compText')][1]//text()"
        ),
    }

    def post_extract_results(self, results):
        return super().post_extract_results([result for result in results if result.title and result.href])


def fail(message: str, code: int = 1) -> int:
    print(message, file=sys.stderr)
    return code


def search(engine: DDGS, query: str, max_results: int):
    received_empty = False
    last_error = None
    for backend in ("yahoo", "brave,duckduckgo,startpage,google,mojeek,yahoo"):
        try:
            results = engine.text(query, max_results=max_results, backend=backend)
            if results:
                return results
            received_empty = True
        except DDGSException as error:
            # DDGS 9.16 raises this for zero hits instead of returning an empty list.
            if str(error) == "No results found.":
                received_empty = True
            else:
                last_error = error
    if not received_empty and last_error is not None:
        raise last_error
    return []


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

    ENGINES["text"]["yahoo"] = YahooWeb
    try:
        results = search(DDGS(timeout=5, verify=certifi.where()), query, max_results)
    except DDGSException as error:
        return fail(f"DDGS search failed: {error}")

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
