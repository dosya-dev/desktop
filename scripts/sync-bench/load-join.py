#!/usr/bin/env python3
"""Join bench step times (full-run.log) with the machine load samples (load.log): mean/max 1-min load per step."""
import re, sys, statistics
from collections import defaultdict
log, load = sys.argv[1], sys.argv[2]
samples = []
for line in open(load):
    m = re.match(r"(\d\d):(\d\d):(\d\d) \{ ([\d.]+) ", line)
    if m: samples.append((int(m[1])*3600+int(m[2])*60+int(m[3]), float(m[4])))
gaps = [(a, b) for (a, _), (b, _) in zip(samples, samples[1:]) if b - a > 90]
steps = defaultdict(list); start = {}
for line in open(log):
    m = re.match(r"(\d\d):(\d\d):(\d\d) (▶|✓|✗) (\S+) run (\d+)", line)
    if not m: continue
    t = int(m[1])*3600+int(m[2])*60+int(m[3]); key = (m[5], m[6])
    if m[4] == "▶": start[key] = t
    elif key in start:
        s0 = start.pop(key); xs = [l for (ts, l) in samples if s0 <= ts <= t] or [l for (ts, l) in samples if abs(ts - t) <= 60]
        stalled = any(a < t and b > s0 for a, b in gaps) if 'gaps' in dir() else False
        if xs: steps[m[5]].append((statistics.mean(xs), max(xs), stalled))
# machine stalls: gaps over 90 s between 30-second load samples mean every process on the box was frozen
gaps = [(a, b) for (a, _), (b, _) in zip(samples, samples[1:]) if b - a > 90]
def hms(t): return f"{t//3600:02d}:{t%3600//60:02d}:{t%60:02d}"
print("Machine stalls (no load sample for >90 s):", ", ".join(f"{hms(a)}–{hms(b)} ({(b-a)//60} min)" for a, b in gaps) or "none")
print()
print("| scenario | runs | mean 1-min load | worst | runs overlapping a stall |"); print("|---|---|---|---|---|")
for name, xs in steps.items():
    print(f"| {name} | {len(xs)} | {statistics.mean(a for a, _, _ in xs):.0f} | {max(b for _, b, _ in xs):.0f} | {sum(1 for _, _, st in xs if st)} |")
