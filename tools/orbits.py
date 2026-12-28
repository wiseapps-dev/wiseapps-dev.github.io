"""Refreshes stellarwise/orbits.json: the orbits of the bright space stations, from CelesTrak's public data.
Keeps the old file if anything looks wrong, so the app never gets a bad one."""
import json, re, sys, time, urllib.request
WANT = [('iss', 25544), ('tiangong', 48274)]
OUT = 'stellarwise/orbits.json'
def check(line): return sum(int(c) if c.isdigit() else c == '-' for c in line[:68]) % 10 == int(line[68])
def main():
    sats = []
    for key, num in WANT:
        req = urllib.request.Request(f'https://celestrak.org/NORAD/elements/gp.php?CATNR={num}&FORMAT=TLE', headers={'User-Agent': 'stellarwise-orbits (wiseapps-dev.github.io)'})
        txt = urllib.request.urlopen(req, timeout=60).read().decode()
        l = [x.rstrip() for x in txt.splitlines() if re.match(r'^[12] ', x)]
        if len(l) != 2 or any(len(x) != 69 or not check(x) or int(x[2:7]) != num for x in l): sys.exit(f'{key}: unexpected data, keeping the old file')
        sats.append({'id': key, 'l1': l[0], 'l2': l[1]}); time.sleep(3)
    json.dump({'v': 1, 'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'source': 'CelesTrak', 'sats': sats}, open(OUT, 'w'), separators=(',', ':'))
    print('ok', [s['l1'][18:32] for s in sats])
main()
