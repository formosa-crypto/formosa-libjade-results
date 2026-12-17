#!/usr/bin/env python3
"""Build the site's manifests from the result files.

Input (written by formosa-libjade's CI, never edited):

    data/proofs/<commit>.json                     proofs timing, main
    data/bench/<runner>/<commit>.json             cycle benchmarks, main
    data/checks/<commit>.json                     checks (KAT, memcheck, CT,
                                                  SCT, extraction, claims), main
    data/pr/<number>/bench/<runner>/<commit>.json cycle benchmarks of a PR run
    data/pr/<number>/proofs/<commit>.json         proofs timing of a PR run
    data/pr/<number>/checks/<commit>.json         checks of a PR run

Output (into OUT_DIR, rebuilt on every deploy):

    index.json               light manifest: main commits (oldest first by
                             commit date) with their run metadata, the PRs
                             that have records (highest number first),
                             and every PR run with its run metadata (for
                             the Compare tab)
    series/proofs.json       proof time per commit (total, per top-level
                             directory) and peak memory of the run,
                             column-wise, for the Trends tab
    series/bench-<r>.json    median and quartiles of the cycles, and the
                             stack, per measurement and commit, column-wise,
                             for the Trends tab
    series/checks.json       outcome (1 passed, 0 failed) per check, target
                             and commit, column-wise, for the Checks tab
    pr/<number>.json         one PR's runs (per head commit: bench, proofs
                             and/or checks), with their merge base

The dashboard fetches index.json first, a series file only on the Trends
tab, and a full result file only for the commits or PR runs it shows.

Usage:  build_index.py [DATA_DIR] [OUT_DIR]
"""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path


def load(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError) as e:
        print(f"skipping {path}: {e}", file=sys.stderr)
        return None


def dump(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, separators=(",", ":")) + "\n")


def instant(date):
    """An ISO date as a sortable instant: dates come with various offsets."""
    try:
        return datetime.fromisoformat(date.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0.0


def bench_m(d):
    """'scheme|backend|operation' -> [median, p25, p75, stack bytes (null
    before the bench measured it)]"""
    return {f'{r["scheme"]}|{r["backend"]}|{r["operation"]}':
            [r["median"], r.get("p25", r["median"]), r.get("p75", r["median"]),
             r.get("stack_bytes")]
            for r in d.get("results", [])}


def proofs_summary(meta):
    """a proofs record's meta -> what the index keeps (no per-file data,
    no memory series)"""
    s = {k: meta[k] for k in ("total_seconds", "files", "machine", "tools", "date", "run_id",
                              "from_pr", "max_file_maxrss") if k in meta}
    if meta.get("memory"):
        s["memory"] = {k: meta["memory"][k] for k in
                       ("peak_total", "peak_easycrypt", "peak_provers")
                       if k in meta["memory"]}
    return s


def checks_summary(d):
    """a checks record -> its outcome, its counts per check, its run"""
    meta, by = d.get("meta", {}), {}
    for r in d.get("results", []):
        n = by.setdefault(r["check"], [0, 0])
        n[0] += bool(r.get("ok"))
        n[1] += 1
    s = {k: meta[k] for k in ("ok", "jobs", "date", "run_id", "run_url") if k in meta}
    s["passed"] = sum(n[0] for n in by.values())
    s["total"] = sum(n[1] for n in by.values())
    s["by_check"] = by
    return s


def main():
    data = Path(sys.argv[1] if len(sys.argv) > 1 else "data")
    out = Path(sys.argv[2] if len(sys.argv) > 2 else ".")

    commits, proofs_groups, bench_series, checks_series = {}, {}, {}, {}

    def entry(sha, meta):
        c = commits.setdefault(sha, {"commit": sha})
        for k in ("commit_date", "subject", "parent"):
            if meta.get(k) and not c.get(k):
                c[k] = meta[k]
        return c

    for f in sorted((data / "proofs").glob("*.json")):
        d = load(f)
        if d is None:
            continue
        meta = d.get("meta", {})
        c = entry(f.stem, meta)
        c["proofs"] = proofs_summary(meta)
        groups = {}
        for x in d.get("files", []):
            top = x["path"].split("/")[0]
            groups[top] = round(groups.get(top, 0) + x["seconds"], 1)
        proofs_groups[f.stem] = groups

    runners = set()
    for f in sorted((data / "bench").glob("*/*.json")):
        d = load(f)
        if d is None:
            continue
        meta, runner = d.get("meta", {}), f.parent.name
        runners.add(runner)
        c = entry(f.stem, meta)
        c.setdefault("bench", {})[runner] = {
            k: meta[k] for k in ("reps", "iters", "env", "date", "run_id", "from_pr")
            if k in meta}
        bench_series.setdefault(runner, {})[f.stem] = bench_m(d)

    for f in sorted((data / "checks").glob("*.json")):
        d = load(f)
        if d is None:
            continue
        entry(f.stem, d.get("meta", {}))["checks"] = checks_summary(d)
        checks_series[f.stem] = {f'{r["check"]}|{r["target"]}': int(bool(r.get("ok")))
                                 for r in d.get("results", [])}

    # by commit date; a merged stack's commits share theirs, and those copied
    # from PR runs record their parent: within a date, parents first, and a
    # record without a parent (a push's head, measured on main) last
    def depth(c, seen=()):
        p = commits.get(c.get("parent"))
        if c.get("parent") is None:
            return len(commits)
        if p is None or p["commit"] in seen:
            return 0
        if instant(p.get("commit_date")) != instant(c.get("commit_date")):
            return 0
        return 1 + depth(p, seen + (c["commit"],))
    ordered = sorted(commits.values(),
                     key=lambda c: (instant(c.get("commit_date")), depth(c), c["commit"]))
    shas = [c["commit"] for c in ordered]

    # series, column-wise over `commits` (null where a commit has no value)
    with_proofs = [s for s in shas if s in proofs_groups]
    dirs = sorted({d for g in proofs_groups.values() for d in g})
    dump(out / "series" / "proofs.json", {
        "commits": with_proofs,
        "total": [commits[s]["proofs"].get("total_seconds") for s in with_proofs],
        "peak": [commits[s]["proofs"].get("memory", {}).get("peak_total") for s in with_proofs],
        "groups": {d: [proofs_groups[s].get(d) for s in with_proofs] for d in dirs},
    })
    for runner, per in bench_series.items():
        cs = [s for s in shas if s in per]
        keys = sorted({k for m in per.values() for k in m})
        dump(out / "series" / f"bench-{runner}.json", {
            "commits": cs,
            "m": {k: [per[s].get(k) for s in cs] for k in keys},
        })

    cs = [s for s in shas if s in checks_series]
    keys = sorted({k for m in checks_series.values() for k in m})
    dump(out / "series" / "checks.json", {
        "commits": cs,
        "r": {k: [checks_series[s].get(k) for s in cs] for k in keys},
    })

    # PRs: one manifest each (runs grouped per head commit), and a summary
    # in the index
    prs, pr_runs = [], []
    for pdir in sorted((data / "pr").glob("*"), key=lambda p: (len(p.name), p.name)):
        if not pdir.name.isdigit():
            continue
        runs = {}

        def run(sha, meta):
            pr = meta.get("pr", {})
            r = runs.setdefault(sha, {"commit": sha})
            for k in ("commit_date", "subject"):
                if meta.get(k) and not r.get(k):
                    r[k] = meta[k]
            for k in ("base", "merge_base", "merge_base_date", "title", "head_ref"):
                if pr.get(k) and not r.get(k):
                    r[k] = pr[k]
            if meta.get("date") and meta["date"] > r.get("date", ""):
                r["date"] = meta["date"]
            return r

        for f in sorted(pdir.glob("bench/*/*.json")):
            d = load(f)
            if d is None:
                continue
            meta = d.get("meta", {})
            run(f.stem, meta).setdefault("bench", {})[f.parent.name] = {
                k: meta[k] for k in ("reps", "iters", "env", "date", "run_id") if k in meta}
        for f in sorted(pdir.glob("proofs/*.json")):
            d = load(f)
            if d is None:
                continue
            meta = d.get("meta", {})
            run(f.stem, meta)["proofs"] = proofs_summary(meta)
        for f in sorted(pdir.glob("checks/*.json")):
            d = load(f)
            if d is None:
                continue
            run(f.stem, d.get("meta", {}))["checks"] = checks_summary(d)
        if not runs:
            continue
        ordered_runs = sorted(runs.values(), key=lambda r: (instant(r.get("date")), r["commit"]))
        last = ordered_runs[-1]
        dump(out / "pr" / f"{pdir.name}.json", {"number": int(pdir.name), "title": last.get("title"),
                                                "head_ref": last.get("head_ref"), "runs": ordered_runs})
        prs.append({"number": int(pdir.name), "title": last.get("title"),
                    "head_ref": last.get("head_ref"), "runs": len(ordered_runs), "last": last.get("date")})
        pr_runs += [{"pr": int(pdir.name), "title": last.get("title"), **r} for r in ordered_runs]
    prs.sort(key=lambda p: p["number"], reverse=True)

    dump(out / "index.json", {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "bench_runners": sorted(runners),
        "commits": ordered,
        "prs": prs,
        "pr_runs": pr_runs,
    })
    print(f"{out}: {len(ordered)} commits, bench runners {sorted(runners)}, {len(prs)} PRs")


if __name__ == "__main__":
    main()
