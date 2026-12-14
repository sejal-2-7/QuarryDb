"""Runs SQL scenarios on real SQLite (Python's built-in sqlite3 module) and
prints the results as JSON, so the differential test can compare QuarryDB
against it.

Input on stdin:  {"scenarios": [["CREATE TABLE ...", "SELECT ..."], ...]}
Output:          {"version": "3.x.y", "scenarios": [[<outcome>, ...], ...]}

Each outcome is {"error": true} or {"rows": [[[tag, value], ...], ...]} where
tag is "n" (NULL), "i" (INTEGER, value as a string), "r" (REAL) or "t" (TEXT).
"""
import json
import math
import sqlite3
import sys


def tag(value):
    if value is None:
        return ["n", None]
    if isinstance(value, bool):
        return ["i", str(int(value))]
    if isinstance(value, int):
        return ["i", str(value)]
    if isinstance(value, float):
        if math.isinf(value):
            return ["r", "Infinity" if value > 0 else "-Infinity"]
        return ["r", value]
    if isinstance(value, str):
        return ["t", value]
    return ["b", value.hex()]


def run(statements):
    connection = sqlite3.connect(":memory:", isolation_level=None)
    outcomes = []
    for sql in statements:
        try:
            rows = connection.execute(sql).fetchall()
            outcomes.append({"rows": [[tag(v) for v in row] for row in rows]})
        except sqlite3.Error:
            outcomes.append({"error": True})
    connection.close()
    return outcomes


def main():
    data = json.load(sys.stdin)
    result = {
        "version": sqlite3.sqlite_version,
        "scenarios": [run(s) for s in data["scenarios"]],
    }
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
