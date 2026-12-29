import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from backend.player_rankings import MAX_POINT_HISTORY, query_player_rankings, validate_observation, public_player_profile
from tools.import_player_rankings import (ensure_final_archive_metadata, publish,
                                          publish_final_observation, publish_observation)


class PlayerRankingTests(unittest.TestCase):
    def test_public_profile_images_only_use_official_https_origins(self):
        url='https://l14-prod-hk-patch-sirius.gamerfusiontech.com/profile/example.png'
        self.assertEqual(public_player_profile({'avatarMasterId':59,'profileCardImages':[url,url],'privateId':'ignored'}),
                         {'avatarMasterId':59,'profileCardImages':[url]})
        for image in ('http://l14-prod-hk-patch-sirius.gamerfusiontech.com/example.png',
                      'https://example.invalid/image.png','https://localhost/image.png',
                      url+'?token=private',url+'#fragment',url.replace('/profile/','/../')):
            with self.assertRaises(ValueError):public_player_profile({'profileCardImages':[image]})
        with self.assertRaises(ValueError):public_player_profile({'avatarMasterId':True})

    def snapshot(self, server="jp"):
        return {"schemaVersion": 1, "serverId": server, "observedAt": "2026-09-30T00:00:00Z", "expiresAt": "2026-09-30T01:00:00Z", "boards": [
            {"eventId": "event-1", "eventName": "Example", "type": "event-points", "entries": [
                {"playerId": str(i), "name": "Player", "rank": i, "score": 100 - i} for i in (1, 2, 3)]}]}

    def test_points_summary_is_scoped_to_board_and_history_to_first_page(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            data = self.snapshot()
            data["boards"][0].update(serverPoints=5_000_000_000,
                                     cutoffs=[{"rank": 1000, "score": 23, "playerId": "private"}])
            data["boards"].append({"type": "total-music", "eventId": "event-1", "entries": []})
            path = publish_observation(data, root, "jp")
            self.assertNotIn("private", path.read_text())
            first = query_player_rankings(root, server="jp", limit=1)
            self.assertEqual(first["cutoffs"], [{"rank": 1000, "score": 23}])
            self.assertEqual(first["cutoffHistory"], [{"observedAt": first["observedAt"], "cutoffs": first["cutoffs"]}])
            self.assertEqual(first["serverPoints"], 5_000_000_000)
            self.assertNotIn("globalProgress", first)
            self.assertEqual(first["pointHistory"], [{"observedAt": first["observedAt"], "points": 5_000_000_000}])
            second = query_player_rankings(root, server="jp", cursor=first["nextCursor"])
            self.assertNotIn("pointHistory", second)
            self.assertNotIn("cutoffHistory", second)
            total = query_player_rankings(root, server="jp", board="total-music")
            self.assertFalse({"pointHistory", "cutoffHistory", "cutoffs", "globalProgress", "serverPoints"} & total.keys())

    def test_cutoffs_record_only_the_ranks_returned_at_each_observation(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            data = self.snapshot()
            board = data["boards"][0]
            board.update(eventId="10", cutoffs=[{"rank": 100, "score": 30}, {"rank": 500, "score": 0}])
            publish_observation(data, root, "jp")
            first = {"observedAt": data["observedAt"], "cutoffs": board["cutoffs"]}
            data["observedAt"] = "2026-09-30T00:10:00Z"
            publish_observation(data, root, "jp")
            board["cutoffs"] = [{"rank": 100, "score": 40}]
            publish_observation(data, root, "jp")
            second = {"observedAt": data["observedAt"], "cutoffs": board["cutoffs"]}
            data["observedAt"] = "2026-09-30T00:20:00Z"
            del board["cutoffs"]
            publish_observation(data, root, "jp")
            result = query_player_rankings(root, server="jp")
            self.assertNotIn("cutoffs", result)
            self.assertEqual(result["cutoffHistory"], [first, second])

    def regional_capture(self, root, server, minute, points=None, *, event="10", final=False):
        value = self.snapshot(server)
        stamp = datetime(2026, 9, 30, tzinfo=timezone.utc) + timedelta(minutes=minute)
        value.update(observedAt=stamp.isoformat(), expiresAt=(stamp + timedelta(minutes=15)).isoformat())
        board = value["boards"][0]
        board.update(eventId=event, cutoffs=[{"rank": 100, "score": minute}])
        if points is not None:
            board["serverPoints"] = points
        return (publish_final_observation if final else publish_observation)(value, root, server)

    def test_global_progress_requires_all_regions_to_advance_between_refreshes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            def capture(minute, values):
                for i, server in enumerate(("global-hmt", "global-en", "global-kr")):
                    self.regional_capture(root, server, minute + i, values[i])
                return query_player_rankings(root, server="global-en")["globalProgress"]["history"]
            capture(0, (100, 20, 30))
            capture(40, (100, 20, 30))
            capture(50, (120, 20, 30))
            capture(60, (120, 25, 36))
            capture(90, (120, 25, 36))
            capture(110, (130, 32, 36))
            rows = capture(120, (130, 32, 40))
            self.assertEqual([r["points"] for r in rows], [150, 150, 170, 181, 181, 198, 202])
            self.assertEqual([r["points"] for r in rows if r.get("refreshed")], [181, 202])
            rows = capture(130, (129, 40, 50))
            self.assertEqual([r["points"] for r in rows], [219])
            self.assertNotIn("refreshed", rows[0])

    def test_global_progress_combines_three_staggered_samples_but_not_rankings(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            servers = ("global-hmt", "global-en", "global-kr")
            self.regional_capture(root, "jp", 1, 999)
            for i, server in enumerate(servers):
                self.regional_capture(root, server, i, 100 * i)
                self.regional_capture(root, server, i + 10, 10_000_000_000 + i)
            for i, server in enumerate(servers):
                data = query_player_rankings(root, server=server, event="10", limit=1)
                self.assertEqual(data["serverPoints"], 10_000_000_000 + i)
                self.assertEqual(data["cutoffs"], [{"rank": 100, "score": i + 10}])
                self.assertEqual([s["cutoffs"][0]["score"] for s in data["cutoffHistory"]], [i, i + 10])
                self.assertEqual(data["globalProgress"], {
                    "points": 30_000_000_003, "oldestAt": "2026-09-30T00:10:00+00:00",
                    "observedAt": "2026-09-30T00:12:00+00:00", "expiresAt": "2026-09-30T00:25:00+00:00",
                    "history": [{"observedAt": "2026-09-30T00:02:00+00:00", "points": 300},
                                {"observedAt": "2026-09-30T00:12:00+00:00", "points": 30_000_000_003, "refreshed": True}],
                })
                page = query_player_rankings(root, server=server, cursor=data["nextCursor"])
                self.assertNotIn("globalProgress", page)
            self.assertNotIn("globalProgress", query_player_rankings(root, server="jp"))

    def test_incomplete_global_progress_does_not_replace_or_block_local_scores(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            self.regional_capture(root, "global-hmt", 1, 100)
            self.regional_capture(root, "global-en", 2, 200)
            def read():
                return query_player_rankings(root, server="global-en", event="10")
            self.assertNotIn("globalProgress", read())
            self.regional_capture(root, "global-kr", 3, 600, event="9")
            self.assertNotIn("globalProgress", read())
            self.regional_capture(root, "global-kr", 4, 0)
            self.assertEqual(read()["globalProgress"]["points"], 300)
            path = self.regional_capture(root, "global-kr", 25, 50)
            self.assertEqual(read()["globalProgress"]["history"], [])
            self.regional_capture(root, "global-kr", 26)
            self.assertIsNone(read()["globalProgress"]["expiresAt"])
            path.write_text("invalid")
            self.assertNotIn("globalProgress", read())
            self.assertEqual(read()["serverPoints"], 200)

    def test_aggregated_archive_keeps_original_sample_times_across_rollover(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for i, server in enumerate(("global-hmt", "global-en", "global-kr")):
                self.regional_capture(root, server, i, 10 + i)
                self.regional_capture(root, server, i + 10, 999, event="11")
                self.regional_capture(root, server, i + 20, final=True)
            result = query_player_rankings(root, server="global-kr", event="10")
            self.assertTrue(result["isFinal"])
            self.assertEqual([s["cutoffs"][0]["score"] for s in result["cutoffHistory"]], [2, 22])
            live = query_player_rankings(root, server="global-kr", event="11")
            self.assertEqual([s["cutoffs"][0]["score"] for s in live["cutoffHistory"]], [12])
            self.assertEqual(result["globalProgress"]["points"], 33)
            self.assertEqual(result["globalProgress"]["observedAt"], "2026-09-30T00:02:00+00:00")
            self.assertIsNone(result["globalProgress"]["expiresAt"])

    def test_points_survive_missing_sample_turnover_and_delayed_finalization(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            def capture(minute, points=None, server="global-hmt", event="1", final=False):
                value = self.snapshot(server)
                value["observedAt"] = f"2026-09-30T00:{minute:02d}:00Z"
                value["boards"][0]["eventId"] = event
                if points is not None:
                    value["boards"][0]["serverPoints"] = points
                (publish_final_observation if final else publish_observation)(value, root, server)
                return query_player_rankings(root, server=server, event=event)

            first = capture(0, 0)
            self.assertEqual(first["serverPoints"], 0)
            working = root / "global-hmt" / "event-1-points.json"
            self.assertEqual(working.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(working.read_text()), first["pointHistory"])
            missing = capture(10)
            self.assertNotIn("serverPoints", missing)
            self.assertEqual(missing["pointHistory"], first["pointHistory"])
            capture(20, 400)
            latest = capture(20, 401)
            self.assertEqual([r["points"] for r in latest["pointHistory"]], [0, 401])
            self.assertEqual(len(capture(21, 999, server="global-en")["pointHistory"]), 1)
            self.assertNotIn("pointHistory", capture(30, event="2"))
            final = capture(40, 580, final=True)
            self.assertTrue(final["isFinal"])
            self.assertEqual([r["points"] for r in final["pointHistory"]], [0, 401, 580])
            self.assertEqual(capture(50, 600, final=True)["pointHistory"], final["pointHistory"])

    def test_points_history_is_bounded_and_discards_private_fields(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            value = self.snapshot()
            now = datetime(2026, 9, 30, tzinfo=timezone.utc)
            history = [{"observedAt": (now - timedelta(minutes=i)).isoformat(), "points": MAX_POINT_HISTORY - i,
                        "account": "private"} for i in range(MAX_POINT_HISTORY, 0, -1)]
            value["boards"][0].update(pointHistory=history, serverPoints=MAX_POINT_HISTORY)
            publish_observation(value, root, "jp")
            rows = query_player_rankings(root, server="jp")["pointHistory"]
            self.assertEqual(len(rows), MAX_POINT_HISTORY)
            self.assertEqual(rows[0]["points"], 1)
            self.assertEqual(rows[-1]["points"], MAX_POINT_HISTORY)
            self.assertNotIn("account", rows[0])

    def test_cutoff_history_keeps_longer_archive_than_live_and_api(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            value = self.snapshot()
            now = datetime(2026, 9, 30, tzinfo=timezone.utc)
            history = [{"observedAt": (now - timedelta(minutes=10 * i)).isoformat(), "name": "private",
                        "cutoffs": [{"rank": 100, "score": MAX_POINT_HISTORY - i, "playerId": "private"}]}
                       for i in range(MAX_POINT_HISTORY, 0, -1)]
            value["boards"][0].update(eventId="10", cutoffHistory=history,
                                     cutoffs=[{"rank": 100, "score": MAX_POINT_HISTORY}])
            path = publish_observation(value, root, "jp")
            working = root / "jp" / "event-10-cutoffs.json"
            self.assertEqual(working.stat().st_mode & 0o777, 0o600)
            self.assertNotIn("private", working.read_text())
            saved = json.loads(working.read_text())
            self.assertEqual(len(saved), MAX_POINT_HISTORY)
            self.assertEqual(saved[0]["cutoffs"], [{"rank": 100, "score": 1}])
            self.assertEqual(json.loads(path.read_text())["boards"][0]["cutoffHistory"], saved[-145:])
            archive = self.regional_capture(root, "jp", 10, final=True)
            final = json.loads(archive.read_text())["boards"][0]["cutoffHistory"]
            self.assertEqual(final[:-1], saved[1:])
            self.assertEqual(query_player_rankings(root, server="jp", event="10")["cutoffHistory"], final[-145:])

    def test_invalid_point_summaries_are_rejected(self):
        for key, bad in (("serverPoints", -1), ("serverPoints", 1 << 53), ("serverPoints", True),
                         ("cutoffs", [{"rank": 0, "score": 20}]), ("cutoffs", [{"rank": 1, "score": False}]),
                         ("cutoffHistory", [{"observedAt": "2026-09-30T00:00:00Z", "cutoffs": [{"rank": 5, "score": -1}]}]),
                         ("cutoffHistory", [{"observedAt": "2026-10-01T00:00:00Z", "cutoffs": []}]),
                         ("pointHistory", [{"observedAt": "2026-09-30T00:00:00", "points": 100}]),
                         ("pointHistory", [{"observedAt": "2026-10-01T00:00:00Z", "points": 100}])):
            with self.subTest(key=key, bad=bad), self.assertRaises(ValueError):
                data = self.snapshot()
                data["boards"][0][key] = bad
                validate_observation(data, "jp")

    def test_independent_servers_and_expired_data(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); source = root / "input.json"
            source.write_text(json.dumps(self.snapshot())); target = publish(source, root, "jp")
            self.assertEqual(target.stat().st_mode & 0o777, 0o644)
            self.assertEqual(query_player_rankings(root, server="global-en")["status"], "unavailable")
            result = query_player_rankings(root, server="jp", now=datetime(2026, 9, 30, 2, tzinfo=timezone.utc))
            self.assertEqual(result["status"], "stale")
            self.assertEqual(result["entries"][0]["playerKey"], "jp:1")

    def test_cursor_cannot_cross_server_event_or_snapshot(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); source = root / "input.json"
            for server in ("jp", "global-en"):
                source.write_text(json.dumps(self.snapshot(server))); publish(source, root, server)
            first = query_player_rankings(root, server="jp", limit=1)
            second = query_player_rankings(root, server="jp", limit=1, cursor=first["nextCursor"])
            self.assertEqual(second["entries"][0]["rank"], 2)
            with self.assertRaises(ValueError):
                query_player_rankings(root, server="global-en", cursor=first["nextCursor"])
            data = self.snapshot(); data["boards"][0]["entries"][0]["score"] = 200
            source.write_text(json.dumps(data)); publish(source, root, "jp")
            with self.assertRaises(ValueError):
                query_player_rankings(root, server="jp", cursor=first["nextCursor"])

    def test_wrong_identity_and_duplicate_players_rejected(self):
        with self.assertRaises(ValueError): validate_observation(self.snapshot(), "global-kr")
        data = self.snapshot(); data["boards"][0]["entries"].append(data["boards"][0]["entries"][0])
        with self.assertRaises(ValueError): validate_observation(data, "jp")

    def test_empty_success_is_distinct_from_missing_board(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); source = root / "input.json"; data = self.snapshot()
            data["boards"][0]["entries"] = []; source.write_text(json.dumps(data)); publish(source, root, "jp")
            self.assertEqual(query_player_rankings(root, server="jp", now=datetime(2026, 9, 30, 0, 5, tzinfo=timezone.utc))["status"], "empty")
            self.assertEqual(query_player_rankings(root, server="jp", board="music")["status"], "unavailable")

    def test_http_route_is_server_scoped_and_not_cached(self):
        from fastapi.testclient import TestClient
        from tests.test_query_http import _make_config, _build_app
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            config = _make_config(root)
            source = root / "input.json"
            source.write_text(json.dumps(self.snapshot()))
            publish(source, config.data_root / "observations", "jp")
            with TestClient(_build_app(config)) as client:
                result = client.get("/api/v1/player-rankings?server=jp&limit=1")
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.headers["cache-control"], "no-store")
                self.assertEqual(result.json()["entries"][0]["playerKey"], "jp:1")
                self.assertEqual(client.get("/api/v1/player-rankings?server=global-hmt").json()["entries"], [])
                self.assertEqual(client.get("/api/v1/player-rankings?server=global").status_code, 400)
                self.assertEqual(client.get("/api/v1/player-rankings?server=jp&cursor=broken").status_code, 400)

    def test_final_archive_is_immutable_and_does_not_replace_current(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            older = self.snapshot('global-hmt')
            older['boards'][0]['eventId'] = '1'
            older['observedAt'] = '2026-10-09T16:00:00Z'
            older['expiresAt'] = '2026-10-09T16:15:00Z'
            current = self.snapshot('global-hmt')
            current['boards'][0]['eventId'] = '2'
            source = root / 'input.json'; source.write_text(json.dumps(current))
            current_path = publish(source, root, 'global-hmt')
            before = current_path.read_bytes()
            final_path = publish_final_observation(older, root, 'global-hmt')
            final_bytes = final_path.read_bytes()
            self.assertEqual(current_path.read_bytes(), before)
            self.assertEqual(final_path.stat().st_mode & 0o777, 0o644)
            self.assertEqual(final_path.parent.stat().st_mode & 0o777, 0o755)
            self.assertTrue(final_path.with_suffix('.meta.json').exists())
            changed = json.loads(json.dumps(older))
            changed['boards'][0]['entries'][0]['score'] = 999
            self.assertEqual(publish_final_observation(changed, root, 'global-hmt'), final_path)
            self.assertEqual(final_path.read_bytes(), final_bytes)
            live = query_player_rankings(root, server='global-hmt', now=datetime(2026, 10, 10, tzinfo=timezone.utc))
            self.assertEqual(live['eventId'], '2')
            self.assertEqual([item['id'] for item in live['events']], ['2', '1'])
            self.assertEqual(live['events'][1]['state'], 'ended')
            self.assertTrue(live['events'][1]['isFinal'])
            final = query_player_rankings(root, server='global-hmt', event='1', limit=1,
                                          now=datetime(2026, 10, 10, tzinfo=timezone.utc))
            self.assertEqual(final['eventId'], '1')
            self.assertTrue(final['isFinal'])
            self.assertEqual(final['status'], 'available')
            self.assertIsNone(final['expiresAt'])
            self.assertEqual(final['totalEntries'], 3)
            with self.assertRaises(ValueError):
                query_player_rankings(root, server='global-hmt', event='2', cursor=final['nextCursor'])
            final_path.write_bytes(final_bytes + b' ')
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                query_player_rankings(root, server='global-hmt', event='1')

    def test_archive_metadata_can_be_repaired_without_recapture(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            value = self.snapshot('global-hmt')
            value['boards'][0]['eventId'] = '1'
            path = publish_final_observation(value, root, 'global-hmt')
            sidecar = path.with_suffix('.meta.json')
            sidecar.unlink()
            self.assertTrue(ensure_final_archive_metadata(root, 'global-hmt', '1'))
            self.assertTrue(sidecar.exists())
            self.assertFalse(ensure_final_archive_metadata(root, 'global-hmt', '2'))
            self.assertEqual(query_player_rankings(root, server='global-hmt')['eventId'], '1')
            self.assertFalse(query_player_rankings(root, server='global-en')['events'])
            with self.assertRaises(ValueError):
                ensure_final_archive_metadata(root, 'global-hmt', '../1')

    def test_empty_final_board_can_be_archived(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            value = self.snapshot('global-hmt')
            value['boards'][0]['eventId'] = '1'
            value['boards'][0]['entries'] = []
            publish_final_observation(value, root, 'global-hmt')
            result = query_player_rankings(root, server='global-hmt', event='1')
            self.assertTrue(result['isFinal'])
            self.assertEqual(result['totalEntries'], 0)
            self.assertEqual(result['status'], 'empty')
            self.assertIsNone(result['expiresAt'])

    def test_final_archive_wins_over_the_same_events_old_live_snapshot(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);value=self.snapshot('global-hmt');value['boards'][0]['eventId']='1'
            source=root/'input.json';source.write_text(json.dumps(value));publish(source,root,'global-hmt')
            value['boards'][0]['entries'][0]['score']=999
            publish_final_observation(value,root,'global-hmt')
            result=query_player_rankings(root,server='global-hmt')
            self.assertTrue(result['isFinal'])
            self.assertEqual(result['entries'][0]['score'],999)
            self.assertEqual(result['status'],'available')


if __name__ == "__main__": unittest.main()
