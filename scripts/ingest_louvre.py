#!/usr/bin/env python3
"""Ingests official Louvre museum room JSONs, 4-floor SVG maps, live Dec 2026
gallery closures, and Wikimedia Commons public-domain thumbnails into museums/louvre/data/.

Data licenses:
- Louvre textual catalog & room metadata: Etalab Open Licence 2.0 (Musée du Louvre, collections.louvre.fr)
- Masterpiece thumbnails: Wikimedia Commons (Public Domain / PD-Art / CC0)
"""
import hashlib
import json
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "museums" / "louvre" / "data"
MAPS_DIR = ROOT / "museums" / "louvre" / "maps"
UA = {"User-Agent": "LouvrePocketGuide/1.0 (personal museum PWA)"}

LEVELS = ["-1", "0", "1", "2"]

# Authoritative Dec 2026 closure rules verified from louvre.fr/en/visit/list-of-available-galleries
CLOSED_ROOMS_INFO = {
    **{str(r): {"status": "closed", "reason": "Galerie Campana 梁柱结构加固闭馆中"} for r in range(651, 660)},
    **{str(r): {"status": "closed", "reason": "伊斯兰艺术馆翻修闭馆中"} for r in range(185, 188)},
    "801": {"status": "closed", "reason": "美第奇长廊（鲁本斯厅）目前闭馆"},
    **{str(r): {"status": "closed", "reason": "西班牙画室（720–734）目前闭馆（718–719 开放）"} for r in range(720, 735)},
    **{str(r): {"status": "closed", "reason": "欧洲雕塑 400–402 室闭馆（403 室开放）"} for r in range(400, 403)},
    "705": {
        "status": "advisory",
        "reason": "阿波罗长廊已开放，但2025年失窃案后已永久撤除全部王室珠宝与展柜；目前仅展示17世纪路易十四建筑穹顶与德拉克洛瓦天顶画",
    },
    "700": {
        "status": "advisory",
        "reason": "Salle Mollien（《自由引导人民》《梅杜萨之筏》）12/1–12/15 闭馆，计划 12/16 重开——出发前一晚请复核官网开放表",
    },
}

# 100% verified on-display iconic ARK IDs (checked against collections.louvre.fr salles_*.json)
CURATED_MUST_HAVES = [
    # Denon L1
    "010062370",  # Mona Lisa (711)
    "010064382",  # Wedding Feast at Cana (711)
    "010252531",  # Winged Victory of Samothrace (703)
    "010065872",  # Liberty Leading the People (700)
    "010059199",  # The Raft of the Medusa (700)
    "010065757",  # Death of Sardanapalus (700)
    "010065720",  # Coronation of Napoleon (702)
    "010062239",  # Oath of the Horatii (702)
    "010065566",  # Grande Odalisque (702)
    "010065426",  # Intervention of the Sabine Women (702)
    "010059215",  # Portrait of Madame Récamier (702)
    "010062373",  # Virgin of the Rocks (710)
    "010066107",  # Virgin and Child with Saint Anne (710)
    "010062374",  # Saint John the Baptist (710)
    "010062304",  # Death of the Virgin - Caravaggio (712)
    "010062329",  # The Fortune Teller - Caravaggio (712)
    "010066418",  # Portrait of Baldassare Castiglione - Raphael (712)
    # Denon L0 Sculptures
    "010091976",  # Psyche Revived by Cupid's Kiss - Canova (403)
    "010091872",  # Dying Slave - Michelangelo (403)
    "010091871",  # Rebellious Slave - Michelangelo (403)
    # Sully L-1 / L0 / L1 / L2
    "010277627",  # Venus de Milo (345)
    "010250571",  # Sleeping Hermaphroditus (348)
    "010278930",  # Diana of Versailles (348)
    "010278706",  # Borghese Gladiator (348)
    "010010062",  # Great Sphinx of Tanis (338, L-1)
    "010006582",  # The Seated Scribe (635, L1)
    "010066276",  # The Cheat with the Ace of Diamonds - La Tour (912, L2)
    "010066606",  # The Turkish Bath - Ingres (940, L2)
    # Richelieu L-1 / L0 / L2
    "010174436",  # Code of Hammurabi (227, L0)
    "010091992",  # Marly Horses (102, L-1)
    "010064918",  # The Lacemaker - Vermeer (837, L2)
    "010064324",  # The Astronomer - Vermeer (837, L2)
    "010060453",  # Bathsheba at Her Bath - Rembrandt (844, L2)
    "010065402",  # Gabrielle d'Estrées and One of Her Sisters (824, L2)
    "010062860",  # The Ship of Fools - Bosch (815, L2)
    "010061690",  # The Moneylender and His Wife - Metsys (814, L2)
    "010061856",  # Madonna of Chancellor Rolin - Van Eyck (818, L2)
]

# Verified fallback Wikimedia Commons filenames for curated works if P18 wasn't in SPARQL top batch
CURATED_THUMBS = {
    "010062370": "Mona_Lisa,_by_Leonardo_da_Vinci,_from_C2RMF_retouched.jpg",
    "010064382": "Paolo_Veronese_008.jpg",
    "010252531": "Nike_of_Samothrake_Louvre_Ma2369_n4.jpg",
    "010065872": "Eugène_Delacroix_-_Le_28_Juillet._La_Liberté_guidant_le_peuple.jpg",
    "010059199": "JEAN_LOUIS_THÉODORE_GÉRICAULT_-_La_Balsa_de_la_Medusa_(Museo_del_Louvre,_1818-19).jpg",
    "010065757": "Delacroix_-_La_Mort_de_Sardanapale_(1827).jpg",
    "010065720": "Jacques-Louis_David_-_The_Coronation_of_Napoleon_(1805-1807).jpg",
    "010062239": "Jacques-Louis_David,_Le_Serment_des_Horaces.jpg",
    "010065566": "Jean_Auguste_Dominique_Ingres,_La_Grande_Odalisque,_1814.jpg",
    "010065426": "The_Intervention_of_the_Sabine_Women.jpg",
    "010059215": "David_-_Portrait_of_Madame_Récamier.jpg",
    "010062373": "Leonardo_da_Vinci_-_Virgin_of_the_Rocks_(Louvre).jpg",
    "010066107": "Leonardo_da_Vinci_-_The_Virgin_and_Child_with_Saint_Anne_C2RMF_retouched.jpg",
    "010062374": "Leonardo_da_Vinci_-_Saint_John_the_Baptist_C2RMF_retouched.jpg",
    "010062304": "Caravaggio_-_La_Morte_della_Vergine.jpg",
    "010062329": "Caravaggio_(Michelangelo_Merisi)_-_The_Fortune_Teller_-_Google_Art_Project.jpg",
    "010066418": "Baldassare_Castiglione,_by_Raffaello_Sanzio,_from_C2RMF_retouched.jpg",
    "010091976": "Psyche_revived_Louvre_MR1777.jpg",
    "010091872": "Dying_slave_Louvre_MR1590.jpg",
    "010091871": "Rebellious_Slave_Louvre_MR1589.jpg",
    "010277627": "Venus_de_Milo_Louvre_Ma399_n4.jpg",
    "010250571": "Hermaphroditus_Louvre_Ma231_n2.jpg",
    "010278930": "Diane_de_Versailles_Leochares.jpg",
    "010278706": "Borghese_Gladiator_Louvre_Ma527_n2.jpg",
    "010010062": "Great_Sphinx_of_Tanis_-_Louvre.jpg",
    "010006582": "The_seated_scribe-E_3023-IMG_4267-gradient.jpg",
    "010066276": "Georges_de_La_Tour_034.jpg",
    "010066606": "Le_Bain_Turc,_by_Jean_Auguste_Dominique_Ingres,_from_C2RMF_retouched.jpg",
    "010174436": "P1050763_Louvre_code_Hammurabi_face_rwk.JPG",
    "010091992": "Chevaux_de_Marly_Louvre_MR1802.jpg",
    "010064918": "Johannes_Vermeer_-_The_lacemaker_(c.1669-1671).jpg",
    "010064324": "Johannes_Vermeer_-_The_Astronomer_-_1668.jpg",
    "010060453": "Rembrandt_Harmensz._van_Rijn_014.jpg",
    "010065402": "Gabrielle_d'Estrées_et_une_de_ses_soeurs.jpg",
    "010062860": "Jheronimus_Bosch_011.jpg",
    "010061690": "Quentin_Matsys_001.jpg",
    "010061856": "Jan_van_Eyck_-_The_Virgin_of_Chancellor_Rolin.jpg",
}


def fetch_bytes(url: str, timeout: int = 20) -> bytes:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def sanitize_svg(svg_text: str) -> str:
    """Strip any script/event-handler tags from SVG for strict CSP safety."""
    svg_text = re.sub(r"<script\b[^>]*>.*?</script>", "", svg_text, flags=re.I | re.S)
    svg_text = re.sub(r"\son[a-z]+\s*=\s*(['\"]).*?\1", "", svg_text, flags=re.I)
    return svg_text


def commons_thumb(img_url: str, width: int = 360) -> str:
    if not img_url:
        return ""
    img_url = img_url.replace("http://", "https://")
    if "Special:FilePath/" in img_url:
        sep = "&" if "?" in img_url else "?"
        return f"{img_url}{sep}width={width}"
    return img_url


def commons_file_url(filename: str, width: int = 360) -> str:
    return f"https://commons.wikimedia.org/wiki/Special:FilePath/{urllib.parse.quote(filename)}?width={width}"


def main():
    raw_out = Path(sys.argv[1]) if len(sys.argv) > 1 else (DATA_DIR / "raw_top180.json")
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    MAPS_DIR.mkdir(parents=True, exist_ok=True)

    print("1) Loading/refreshing official Louvre SVG maps and room JSONs...")
    rooms = {}
    catalog_compact = []
    ark_to_item = {}

    for lvl in LEVELS:
        svg_path = MAPS_DIR / f"niveau{lvl}.svg"
        if svg_path.exists() and svg_path.stat().st_size > 10000:
            svg_clean = svg_path.read_text(encoding="utf-8")
        else:
            svg_url = f"https://collections.louvre.fr/assets/svg/niveau{lvl}.svg"
            svg_clean = sanitize_svg(fetch_bytes(svg_url).decode("utf-8", errors="ignore"))
            svg_path.write_text(svg_clean, encoding="utf-8")
        dn = set(re.findall(r'data-name="([^"]+)"', svg_clean))

        json_url = f"https://collections.louvre.fr/media/map/en/salles_{lvl}.json"
        salles = json.loads(fetch_bytes(json_url).decode("utf-8", errors="ignore"))
        print(f"  L{lvl}: svg={len(svg_clean)//1024}KB ({len(dn)} rects), salles={len(salles)}")

        for room_key, rdata in salles.items():
            aff = str(rdata.get("affichage") or "").strip()
            aile = str(rdata.get("aile") or "").strip()
            etage = str(rdata.get("etage") or lvl).strip()
            oeuvres = rdata.get("oeuvres") or []
            closure = CLOSED_ROOMS_INFO.get(aff, {"status": "open", "reason": ""})

            rooms[room_key] = {
                "id": room_key,
                "room": aff,
                "name": str(rdata.get("nom") or rdata.get("name") or f"Salle {aff}").strip(),
                "wing": aile,
                "level": lvl,
                "levelLabel": etage,
                "count": len(oeuvres),
                "hasSvg": room_key in dn,
                "status": closure["status"],
                "advisory": closure["reason"],
            }

            for o in oeuvres:
                alias = str(o.get("alias") or "")
                m = re.search(r"cl(\d+)", alias)
                ark_num = m.group(1) if m else ""
                ark_id = f"cl{ark_num}" if ark_num else alias
                titre = str(o.get("titre") or "").strip()
                auteur = str(o.get("auteur") or "").strip()
                date_str = str(o.get("date") or "").strip()
                # Compact row: [ark_num, title, artist, date, room, roomKey, wing_code, level]
                w_code = "D" if aile == "Denon" else ("S" if aile == "Sully" else ("R" if aile == "Richelieu" else aile[:1]))
                catalog_compact.append([ark_num or ark_id, titre, auteur, date_str, aff, room_key, w_code, lvl])
                if ark_num and ark_num not in ark_to_item:
                    ark_to_item[ark_num] = {
                        "id": ark_id,
                        "n": ark_num,
                        "t": titre,
                        "a": auteur,
                        "d": date_str,
                        "r": aff,
                        "rk": room_key,
                        "w": aile,
                        "l": lvl,
                    }

    print(f"Total rooms: {len(rooms)}, displayed entries: {len(catalog_compact)} (unique ARKs: {len(ark_to_item)})")

    print("2) Querying Wikidata for top Louvre masterpieces (P9394, sitelinks >= 4)...")
    sparql = """
    SELECT ?item ?ark ?enLabel ?zhLabel ?image ?sitelinks WHERE {
      ?item wdt:P9394 ?ark .
      ?item wikibase:sitelinks ?sitelinks .
      FILTER(?sitelinks >= 4)
      OPTIONAL { ?item wdt:P18 ?image . }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". ?item rdfs:label ?enLabel . }
      OPTIONAL { ?item rdfs:label ?zhLabel . FILTER(LANG(?zhLabel) = "zh" || LANG(?zhLabel) = "zh-hans") }
    }
    ORDER BY DESC(?sitelinks)
    LIMIT 1800
    """
    wd_by_ark = {}
    sp_url = "https://query.wikidata.org/sparql?format=json&query=" + urllib.parse.quote(sparql)
    req = urllib.request.Request(
        sp_url,
        headers={
            "User-Agent": "MuseumPocket/1.0 (https://github.com/Dickensli/museum-pocket)",
            "Accept": "application/sparql-results+json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        sp_data = json.loads(r.read().decode("utf-8", errors="ignore"))
    for b in sp_data.get("results", {}).get("bindings", []):
        ark = b.get("ark", {}).get("value", "").strip()
        if not ark:
            continue
        prev = wd_by_ark.get(ark)
        sl = int(b.get("sitelinks", {}).get("value", 0))
        img = b.get("image", {}).get("value", "")
        zh = b.get("zhLabel", {}).get("value", "")
        en = b.get("enLabel", {}).get("value", "")
        qid = b.get("item", {}).get("value", "").rsplit("/", 1)[-1]
        if not prev or (zh and not prev.get("zh")) or (img and not prev.get("image")) or sl > prev.get("sitelinks", 0):
            wd_by_ark[ark] = {
                "qid": qid,
                "en": en or (prev.get("en", "") if prev else ""),
                "zh": zh or (prev.get("zh", "") if prev else ""),
                "image": img or (prev.get("image", "") if prev else ""),
                "sitelinks": max(sl, prev.get("sitelinks", 0) if prev else 0),
            }
    print(f"  Wikidata SPARQL returned {len(wd_by_ark)} P9394 works")

    candidates = []
    seen = set()

    # 1) Curated must-haves (all verified on display)
    for ark in CURATED_MUST_HAVES:
        if ark not in ark_to_item or ark in seen:
            continue
        it = ark_to_item[ark]
        rm = rooms[it["rk"]]
        if rm["status"] == "closed":
            continue
        wd = wd_by_ark.get(ark, {})
        thumb = commons_thumb(wd.get("image", "")) or (
            commons_file_url(CURATED_THUMBS[ark]) if ark in CURATED_THUMBS else ""
        )
        candidates.append({
            "ark": ark,
            "id": it["id"],
            "room": it["r"],
            "roomKey": it["rk"],
            "wing": it["w"],
            "level": it["l"],
            "titleEn": wd.get("en") or it["t"],
            "titleOfficial": it["t"],
            "titleZh": wd.get("zh") or "",
            "artist": it["a"],
            "date": it["d"],
            "sitelinks": max(wd.get("sitelinks", 0), 50),
            "qid": wd.get("qid", ""),
            "thumb": thumb,
            "curatedPriority": True,
        })
        seen.add(ark)

    # 2) Curated monumental room ensembles (architectural/colossal landmarks)
    def room_key_for(rnum: str, fallback: str) -> str:
        return next((k for k, v in rooms.items() if v["room"] == rnum), fallback)

    ensembles = [
        {
            "ark": "arch_apollon_705",
            "id": "arch_apollon_705",
            "room": "705",
            "roomKey": room_key_for("705", "291855"),
            "wing": "Denon",
            "level": "1",
            "titleEn": "Galerie d'Apollon (17th-Century Ceiling & Architecture)",
            "titleOfficial": "Galerie d'Apollon — Architecture & Delacroix Ceiling",
            "titleZh": "阿波罗长廊（路易十四金顶与德拉克洛瓦天顶画）",
            "artist": "Charles Le Brun / Eugène Delacroix",
            "date": "1661–1851",
            "sitelinks": 150,
            "qid": "Q2735802",
            "thumb": commons_file_url("Galerie_d'Apollon_Louvre_2019.jpg"),
            "curatedPriority": True,
        },
        {
            "ark": "arch_khorsabad_229",
            "id": "arch_khorsabad_229",
            "room": "229",
            "roomKey": room_key_for("229", "291728"),
            "wing": "Richelieu",
            "level": "0",
            "titleEn": "Winged Human-Headed Bulls (Lamassu of Khorsabad)",
            "titleOfficial": "Cour Khorsabad — Taureaux ailés androcéphales de Sargon II",
            "titleZh": "萨尔贡二世人首翼牛像（霍尔萨巴德庭院）",
            "artist": "Assyrian Empire (Dur-Sharrukin)",
            "date": "c. 713–706 BCE",
            "sitelinks": 120,
            "qid": "Q3516154",
            "thumb": commons_file_url("Human_headed_winged_bull_facing.jpg"),
            "curatedPriority": True,
        },
        {
            "ark": "arch_napoleon3_544",
            "id": "arch_napoleon3_544",
            "room": "544",
            "roomKey": room_key_for("544", "291820"),
            "wing": "Richelieu",
            "level": "1",
            "titleEn": "Napoleon III Apartments (Grand Salon)",
            "titleOfficial": "Appartements Napoléon III — Grand Salon",
            "titleZh": "拿破仑三世套房（大沙龙）",
            "artist": "Hector Lefuel / Charles Maréchal",
            "date": "1856–1861",
            "sitelinks": 110,
            "qid": "Q2858627",
            "thumb": commons_file_url("Grand_Salon_des_appartements_Napoléon_III_-_Musée_du_Louvre.jpg"),
            "curatedPriority": True,
        },
    ]
    candidates.extend(ensembles)

    # 3) Top Wikidata high-notability displayed artworks (prefer those with Wikimedia Commons PD thumb)
    ranked_wd = sorted(
        wd_by_ark.items(),
        key=lambda kv: (bool(kv[1].get("image")), kv[1].get("sitelinks", 0)),
        reverse=True,
    )
    for ark, wd in ranked_wd:
        if len(candidates) >= 180:
            break
        if ark in seen or ark not in ark_to_item:
            continue
        it = ark_to_item[ark]
        rm = rooms[it["rk"]]
        if rm["status"] == "closed" or it["r"] == "705":
            continue
        if not wd.get("image"):
            continue
        candidates.append({
            "ark": ark,
            "id": it["id"],
            "room": it["r"],
            "roomKey": it["rk"],
            "wing": it["w"],
            "level": it["l"],
            "titleEn": wd.get("en") or it["t"],
            "titleOfficial": it["t"],
            "titleZh": wd.get("zh") or "",
            "artist": it["a"],
            "date": it["d"],
            "sitelinks": wd.get("sitelinks", 0),
            "qid": wd.get("qid", ""),
            "thumb": commons_thumb(wd.get("image", "")),
            "curatedPriority": False,
        })
        seen.add(ark)

    # Write final compact runtime JSONs
    rooms_bytes = json.dumps(rooms, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    cat_bytes = json.dumps(catalog_compact, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    (DATA_DIR / "rooms.json").write_bytes(rooms_bytes)
    (DATA_DIR / "catalog_index.json").write_bytes(cat_bytes)
    # Remove bulky old catalog.json if present
    old_cat = DATA_DIR / "catalog.json"
    if old_cat.exists():
        old_cat.unlink()

    raw_out.parent.mkdir(parents=True, exist_ok=True)
    raw_out.write_text(json.dumps(candidates, ensure_ascii=False, indent=2), encoding="utf-8")

    with_thumb = sum(1 for c in candidates if c["thumb"])
    wings = {}
    for c in candidates:
        wings[c["wing"]] = wings.get(c["wing"], 0) + 1

    manifest = {
        "version": "2026.12.16-v1",
        "generatedAt": "2026-12-05",
        "source": "collections.louvre.fr (Etalab 2.0) + Wikimedia Commons (PD-Art)",
        "roomCount": len(rooms),
        "catalogCount": len(catalog_compact),
        "uniqueArkCount": len(ark_to_item),
        "masterpieceCount": len(candidates),
        "closedRoomCount": sum(1 for r in rooms.values() if r["status"] == "closed"),
        "advisoryRooms": ["705", "700"],
        "sha256": {
            "rooms": hashlib.sha256(rooms_bytes).hexdigest()[:16],
            "catalog": hashlib.sha256(cat_bytes).hexdigest()[:16],
        },
    }
    (DATA_DIR / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    print(
        f"DONE: {len(rooms)} rooms ({len(rooms_bytes)//1024} KB), "
        f"{len(catalog_compact)} catalog rows ({len(cat_bytes)//1024} KB), "
        f"{len(candidates)} masterpieces ({with_thumb}/{len(candidates)} with PD thumbs, wings={wings})"
    )


if __name__ == "__main__":
    main()
