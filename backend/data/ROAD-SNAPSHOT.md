# Kuopio Bites offline car-road distances (ODbL 1.0)

The fixed restaurant is at Jalkasenkatu 7, 70820 Kuopio, Finland. This snapshot contains numeric road-route distances in metres from the restaurant to public building coordinates, not customer addresses or order information. OSRM chooses its normal car-profile route (no live traffic). Unit numbers are discarded before address matching; a conservative maximum is used for the verified near-building cluster. No distance is guessed for missing/unroutable points. A quote outside 20 km is ineligible, using the existing configured delivery bands.

Sources:
- **© OpenStreetMap contributors** ([ODbL 1.0](https://www.openstreetmap.org/copyright)); North Savo extract at https://download.openstreetmap.fr/extracts/europe/finland/north_savo.osm.pbf, snapshot 2027-01-01T01:21:21Z; published MD5 verified.
- OSRM v26.8.0, image ghcr.io/project-osrm/osrm-backend:26.8.0-debian (amd64 manifest SHA256 05d11e09c919d32996c3ae0784fda841c688943cf4ae4ec67f38d222082d04af). Standard car profile, MLD. More: https://project-osrm.org/
- Public building coordinates: Finnish Environment Institute (Syke) Ryhti open address dataset, CC BY 4.0, https://ryhti.syke.fi/en/front-page/services/. Address dataset SHA256 is bound inside the road snapshot.
- The ODbL distance-data extract is distributed in the storefront as /kuopio-road-distances.json.gz.b64. It contains a base64-encoded gzip JSON; decode with `base64 -d kuopio-road-distances.json.gz.b64 | gunzip`. The underlying road data is available under ODbL 1.0 and address points are attributed as above.

## Regeneration / operational notes

Refresh the road graph and matching address snapshot on a regular cadence (recommend weekly), or sooner when delivery boundaries, restaurant origin or roads change. OSRM does not know live traffic or every temporary closure. Do not silently revert to a straight-line estimate on missing/invalid snapshot or unreachable address. The existing provider configuration can explicitly select a private OSRM endpoint or a separately configured legacy Google provider; old estimate is an explicit emergency rollback only.

Run this on an authorized development computer with local Docker and sufficient disk/RAM, not within checkout, not on the public OSRM demo:

```sh
mkdir -p /tmp/kuopio-road-refresh
cd /tmp/kuopio-road-refresh
curl -fLO https://download.openstreetmap.fr/extracts/europe/finland/north_savo.osm.pbf
curl -fLO https://download.openstreetmap.fr/extracts/europe/finland/north_savo.osm.pbf.md5
md5sum -c north_savo.osm.pbf.md5
curl -fLO https://download.openstreetmap.fr/extracts/europe/finland/north_savo.state.txt
IMAGE=ghcr.io/project-osrm/osrm-backend:26.8.0-debian
docker run --rm -v "$PWD:/data" "$IMAGE" osrm-extract -p /opt/car.lua /data/north_savo.osm.pbf
docker run --rm -v "$PWD:/data" "$IMAGE" osrm-partition /data/north_savo.osrm
docker run --rm -v "$PWD:/data" "$IMAGE" osrm-customize /data/north_savo.osrm
docker run --rm -d --name kuopio-road-refresh -p 127.0.0.1:5001:5000 -v "$PWD:/data" "$IMAGE" osrm-routed --algorithm mld /data/north_savo.osrm
# From repo root, set the actual date from north_savo.state.txt in ISO format:
python backend/scripts/precompute-road-distances.py --addresses backend/data/kuopio-public-addresses.json.gz --output backend/data/kuopio-road-distances.json.gz.b64 --osm-timestamp 'YYYY-MM-DDTHH:MM:SSZ'
cp backend/data/kuopio-road-distances.json.gz.b64 frontend/public/kuopio-road-distances.json.gz.b64
docker stop kuopio-road-refresh
```

The script requires a local/private endpoint, never a public demo, and no customer data. Verify snapshot hash/coordinates, route availability and the new data timestamp. Re-run public address road QA and billing checks; if source routes change, intentionally refresh fixture results after review rather than bypass tests. Re-run backend CI/PostgreSQL and browser CI. Publish the matching data asset and code together, with controlled rollout/rollback and no DB/fee changes.

Initial coverage: 24,609 unique points evaluated; 22,577 returned a valid road distance, 2,032 had no verified route (often disconnected or distant from a drivable road, including islands). Such points intentionally have null. No actual order or payment was placed during QA.
